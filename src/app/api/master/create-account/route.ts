import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { DEFAULT_AGENT_FEATURES, getPlanFeatures } from "@/lib/features";
import { supabaseAdmin } from "@/lib/flows/admin-client";

export async function POST(request: Request) {
  try {
    const supabase = await createClient();

    // Check if user is master admin
    const {
      data: { user },
      error: userErr,
    } = await supabase.auth.getUser();

    if (userErr || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile, error: profileErr } = await supabase
      .from("profiles")
      .select("is_master_admin")
      .eq("user_id", user.id)
      .maybeSingle();

    if (profileErr || !profile?.is_master_admin) {
      return NextResponse.json(
        { error: "Only master admin can create accounts" },
        { status: 403 },
      );
    }

    const body = (await request.json().catch(() => null)) as {
      email?: unknown;
      fullName?: unknown;
      ownerName?: unknown;
      plan?: unknown;
    } | null;

    const email = typeof body?.email === "string" ? body.email.trim() : "";
    const fullName =
      typeof body?.fullName === "string" ? body.fullName.trim() : "";
    const plan =
      typeof body?.plan === "string" ? body.plan : "pro";

    // Validation
    if (!email || !fullName) {
      return NextResponse.json(
        { error: "Email and fullName are required" },
        { status: 400 },
      );
    }

    if (!email.includes("@")) {
      return NextResponse.json(
        { error: "Invalid email format" },
        { status: 400 },
      );
    }

    const { data: selectedPlan } = await supabaseAdmin().from("crm_plans").select("key, enabled_features, agent_enabled_features").eq("key", plan).maybeSingle();
    if (!selectedPlan && !["free", "pro", "business", "enterprise"].includes(plan)) {
      return NextResponse.json(
        { error: "Invalid plan" },
        { status: 400 },
      );
    }

    // 1. Create auth user with master admin secret key
    // For this, we need to use the service_role client
    // Generate a temporary password
    const tempPassword = Math.random().toString(36).slice(-12);

    // Create the user via admin API (this requires service_role key)
    // NOTE: In production, you might want to use Supabase's admin SDK
    // or handle this differently. For now, we'll create via the regular client
    // and send invitation instead.

    // Criar usuário exige a chave de serviço: usa o cliente admin (o da sessão não tem permissão).
    const admin = supabaseAdmin();
    const ownerName = typeof body?.ownerName === "string" && body.ownerName.trim() ? body.ownerName.trim() : fullName;
    const { data: { user: newUser }, error: createUserErr } = await admin.auth.admin.createUser({
      email,
      password: tempPassword,
      email_confirm: true,
      user_metadata: {
        full_name: ownerName,
      },
    });

    if (createUserErr || !newUser) {
      console.error("[create-account] auth error:", createUserErr);
      // If email already exists, we can still proceed but note it
      if (createUserErr?.message?.includes("already exists")) {
        return NextResponse.json(
          { error: "Email already registered" },
          { status: 400 },
        );
      }
      throw createUserErr || new Error("Failed to create user");
    }

    // 2. Create account (o gatilho de cadastro já cria uma conta pessoal: reaproveita e renomeia)
    const { data: jaCriada } = await admin.from("accounts").select("id").eq("owner_user_id", newUser.id).maybeSingle();
    const { data: accountData, error: accountErr } = jaCriada
      ? await admin.from("accounts").update({ name: fullName, plan, default_currency: "BRL" }).eq("id", jaCriada.id).select("id").single()
      : await admin
      .from("accounts")
      .insert({
        name: fullName,
        owner_user_id: newUser.id,
        plan,
        default_currency: "BRL",
      })
      .select("id")
      .single();

    if (accountErr || !accountData) {
      console.error("[create-account] account creation error:", accountErr);
      throw accountErr || new Error("Failed to create account");
    }

    // 3. Update profile with account info
    const { error: profileUpdateErr } = await admin
      .from("profiles")
      .update({
        full_name: ownerName,
        account_id: accountData.id,
        account_role: "owner",
      })
      .eq("user_id", newUser.id);

    if (profileUpdateErr) {
      console.error("[create-account] profile update error:", profileUpdateErr);
      throw profileUpdateErr;
    }

    // 4. Create account features record
    const { error: featuresErr } = await admin
      .from("account_features")
      .upsert({
        account_id: accountData.id,
        plan,
        enabled_features: selectedPlan?.enabled_features ?? getPlanFeatures(plan),
        agent_enabled_features: selectedPlan?.agent_enabled_features ?? DEFAULT_AGENT_FEATURES,
        updated_by_user_id: user.id,
      }, { onConflict: "account_id" });

    if (featuresErr) {
      console.error("[create-account] features error:", featuresErr);
      // Not critical, continue
    }

    return NextResponse.json({
      ok: true,
      accountId: accountData.id,
      userId: newUser.id,
      tempPassword, // Only return to master admin in response (not ideal for production)
    });
  } catch (err) {
    console.error("[create-account] error:", err);
    const message =
      err instanceof Error ? err.message : (err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : "Internal server error");
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
