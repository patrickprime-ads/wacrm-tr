'use client';
import { origemDoLead } from '@/lib/lead-origin';

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import Link from 'next/link';
import { createClient } from '@/lib/supabase/client';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { cn } from '@/lib/utils';
import {
  formatBrazilianPhone,
  whatsappContactDisplayName,
} from '@/lib/whatsapp/contact-display';
import type {
  Conversation,
  Message,
  MessageReaction,
  Contact,
  ConversationStatus,
  MessageTemplate,
  Profile,
} from '@/types';
import {
  MessageSquare,
  ChevronDown,
  UserPlus,
  Check,
  Clock,
  ArrowLeft,
  RefreshCw,
  PanelRightOpen,
  PanelRightClose,
  Bot,
  CalendarClock,
  BadgeDollarSign,
} from 'lucide-react';
import { format, isToday, isYesterday, differenceInHours } from 'date-fns';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { MessageBubble } from './message-bubble';
import { MessageActions } from './message-actions';
import {
  MessageComposer,
  CHAT_MEDIA_BUCKET,
  type SendMediaPayload,
} from './message-composer';
import { deleteAccountMedia } from '@/lib/storage/upload-media';
import { TemplatePicker } from './template-picker';
import { buildReplyPreview } from './reply-quote';
import { toast } from 'sonner';

interface ReplyDraft {
  id: string;
  authorLabel: string;
  preview: string;
}

interface InboxAiAgent {
  id: string;
  name: string;
  role: string;
  followup_quick_delays?: number[];
}

function renderTemplateBody(body: string, params: string[]): string {
  return body.replace(/\{\{(\d+)\}\}/g, (_, raw) => {
    const idx = Number(raw) - 1;
    return params[idx] ?? `{{${raw}}}`;
  });
}

interface MessageThreadProps {
  conversation: Conversation | null;
  contact: Contact | null;
  messages: Message[];
  onMessagesLoaded: (messages: Message[]) => void;
  onNewMessage: (message: Message) => void;
  onUpdateMessage: (id: string, updates: Partial<Message>) => void;
  onStatusChange: (conversationId: string, status: ConversationStatus) => void;
  onAssignChange: (
    conversationId: string,
    assignedAgentId: string | null
  ) => void;
  /**
   * On mobile, the thread is shown full-screen with the conversation list
   * hidden. This callback lets the page deselect the active conversation
   * and reveal the list again. Rendered as a back-arrow in the header on
   * mobile only.
   */
  onBack?: () => void;
  /**
   * Increment to force the messages + reactions fetch effects to refire.
   * Parent bumps this on realtime reconnect / tab visibility → visible
   * so the open thread catches up on any events sent while the WS was
   * disconnected or the tab was throttled. Optional so existing callers
   * keep working.
   */
  resyncToken: number;
  /**
   * Fired by the manual-refresh button in the thread header. The parent
   * typically bumps the same `resyncToken` it controls — this gives the
   * user? a way to force a refetch when they suspect realtime missed an
   * event (or they're impatient). Optional so existing callers keep
   * working; the button is only rendered when this is provided.
   */
  onRefresh?: () => void;
  /**
   * Desktop-only contact-panel toggle. The page owns the open/closed
   * state (it's the one that renders the sidebar), so the thread just
   * reflects it and asks the page to flip it. Both optional so existing
   * callers keep working; the toggle button only renders when
   * `onToggleContactPanel` is wired up.
   */
  contactPanelOpen: boolean;
  onToggleContactPanel?: () => void;
  officialMetaConnected?: boolean;
}

function formatDateSeparator(dateStr: string): string {
  const date = new Date(dateStr);
  if (isToday(date)) return 'Hoje';
  if (isYesterday(date)) return 'Ontem';
  return format(date, 'MMMM d, yyyy');
}

function groupMessagesByDate(messages: Message[]) {
  const groups: { date: string; messages: Message[] }[] = [];
  let currentDate = '';

  for (const msg of messages) {
    const day = format(new Date(msg.created_at), 'yyyy-MM-dd');
    if (day !== currentDate) {
      currentDate = day;
      groups.push({ date: msg.created_at, messages: [msg] });
    } else {
      groups[groups.length - 1].messages.push(msg);
    }
  }

  return groups;
}

const STATUS_OPTIONS: {
  label: string;
  value: ConversationStatus;
  color: string;
}[] = [
  { label: 'Aberta', value: 'open', color: 'text-primary' },
  { label: 'Pendente', value: 'pending', color: 'text-amber-400' },
  { label: 'Encerrada', value: 'closed', color: 'text-muted-foreground' },
];

/**
 * WhatsApp-style doodle background applied to the chat area (both the
 * active thread and the empty state). The SVG tile lives at
 * `/public/inbox-doodle.svg`; the slate-950 colour sits underneath so
 * the doodles read as a subtle pattern rather than a stark grid.
 *
 * Defined once at module scope so the two render paths can't drift —
 * if we ever switch the asset, both spots update together.
 */
const DOODLE_BG_CLASSES =
  "bg-background bg-[url('/inbox-doodle.svg')] bg-repeat";

export function MessageThread({
  conversation,
  contact,
  messages,
  onMessagesLoaded,
  onNewMessage,
  onUpdateMessage,
  onStatusChange,
  onAssignChange,
  onBack,
  resyncToken = 0,
  onRefresh,
  contactPanelOpen,
  onToggleContactPanel,
  officialMetaConnected = false,
}: MessageThreadProps) {
  const { user, accountId, profile } = useAuth();
  const canEditAi = useCan('edit-settings');
  const [loading, setLoading] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [templateModalOpen, setTemplateModalOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [aiAgents, setAiAgents] = useState<InboxAiAgent[]>([]);
  const [selectedAiAgentId, setSelectedAiAgentId] = useState<string | null>(
    null
  );
  const [aiMode, setAiMode] = useState<'off' | 'assist' | 'auto'>('off');
  const [autoSettingsOpen, setAutoSettingsOpen] = useState(false);
  const [savingAutoSettings, setSavingAutoSettings] = useState(false);
  const [autoSettings, setAutoSettings] = useState({
    max_auto_replies_24h: 3,
    active_hour_start: 8,
    active_hour_end: 20,
    require_unassigned: true,
  });
  const [reactions, setReactions] = useState<MessageReaction[]>([]);
  // Purely visual spin state for the manual-refresh button. The actual
  // refetch is fire-and-forget through `onRefresh` (which bumps the
  // parent's resyncToken); the 700ms spin is just feedback so the click
  // doesn't feel like a no-op. Cleared via the timer ref on unmount.
  const [isRefreshing, setIsRefreshing] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
      }
    };
  }, []);
  const handleRefreshClick = useCallback(() => {
    if (isRefreshing || !onRefresh) return;
    setIsRefreshing(true);
    onRefresh();
    refreshTimerRef.current = setTimeout(() => {
      setIsRefreshing(false);
      refreshTimerRef.current = null;
    }, 700);
  }, [isRefreshing, onRefresh]);
  const [replyTo, setReplyTo] = useState<ReplyDraft | null>(null);

  // Profiles are bounded by RLS to rows the current user? is allowed to
  // see — today that's just the current user, but the dropdown keeps the
  // shape ready for shared-team workspaces without a refactor.
  useEffect(() => {
    let cancelled = false;
    const supabase = createClient();
    supabase
      .from('profiles')
      .select('*')
      .order('full_name')
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('Failed to fetch profiles:', error);
          return;
        }
        setProfiles((data as Profile[]) ?? []);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 24-hour session timer
  const sessionInfo = useMemo(() => {
    if (!messages.length) return { expired: false, remaining: '' };

    // Find last customer message
    const lastCustomerMsg = [...messages]
      .reverse()
      .find((m) => m.sender_type === 'customer');

    if (!lastCustomerMsg)
      return { expired: true, remaining: 'Sem mensagens do cliente' };

    const hoursSince = differenceInHours(
      new Date(),
      new Date(lastCustomerMsg.created_at)
    );
    const expired = hoursSince >= 24;

    if (expired) {
      return { expired: true, remaining: 'Encerrada' };
    }

    const hoursLeft = 24 - hoursSince;
    const remaining =
      hoursLeft >= 1
        ? `${Math.floor(hoursLeft)}h restantes`
        : `${Math.floor(hoursLeft * 60)}min restantes`;

    return { expired, remaining };
  }, [messages]);

  // Store latest callback in a ref so fetchMessages doesn't need to
  // depend on `onMessagesLoaded` — otherwise parent re-renders cause
  // fetchMessages to change → useEffect re-fires → refetch → realtime
  // UPDATE on conversations.unread_count → parent re-renders → LOOP.
  // The ref is written inside an effect so the mutation doesn't happen
  // during render (React 19 refs rule); consumers only read `.current`
  // inside the async fetch completion, which runs after the render.
  const onMessagesLoadedRef = useRef(onMessagesLoaded);
  useEffect(() => {
    onMessagesLoadedRef.current = onMessagesLoaded;
  });

  const conversationId = conversation?.id;
  const hasUnread = (conversation?.unread_count ?? 0) > 0;

  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    const db = createClient();
    Promise.all([
      db
        .from('ai_agents')
        .select('id, name, role, followup_quick_delays')
        .eq('is_active', true)
        .order('created_at'),
      db
        .from('conversation_ai_settings')
        .select(
          'agent_id, mode, max_auto_replies_24h, active_hour_start, active_hour_end, require_unassigned'
        )
        .eq('conversation_id', conversationId)
        .maybeSingle(),
    ]).then(([agentsResult, settingResult]) => {
      if (cancelled) return;
      const available = (agentsResult.data ?? []) as InboxAiAgent[];
      setAiAgents(available);
      const setting = settingResult.data;
      const loadedMode = setting?.mode as 'off' | 'assist' | 'auto' | undefined;
      const configured =
        loadedMode && loadedMode !== 'off' ? setting?.agent_id : null;
      setSelectedAiAgentId(configured ?? available[0]?.id ?? null);
      setAiMode(loadedMode ?? (available.length ? 'assist' : 'off'));
      if (setting) {
        setAutoSettings({
          max_auto_replies_24h: setting.max_auto_replies_24h ?? 3,
          active_hour_start: setting.active_hour_start ?? 8,
          active_hour_end: setting.active_hour_end ?? 20,
          require_unassigned: setting.require_unassigned ?? true,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  // Fetch messages whenever the selected conversation changes. Kept
  // separate from the unread-reset effect so that incoming messages
  // arriving while the thread is open don't trigger a full refetch —
  // they only flip hasUnread, which only the reset effect listens to.
  useEffect(() => {
    if (!conversationId) return;

    const supabase = createClient();
    let cancelled = false;

    (async () => {
      setLoading(true);

      const { data, error } = await supabase
        .from('messages')
        .select('*')
        .eq('conversation_id', conversationId)
        .order('created_at', { ascending: true });

      if (cancelled) return;

      if (error) {
        console.error('Failed to fetch messages:', error);
      } else {
        onMessagesLoadedRef.current(data ?? []);
      }

      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
    // `resyncToken` is included so the parent can force a refetch when
    // the realtime channel reconnects or the tab regains focus —
    // realtime is best-effort and any message events sent while the WS
    // was disconnected or throttled are otherwise lost.
  }, [conversationId, resyncToken]);

  // Reactions fetch — pulls the current state from the DB. Kept separate
  // from the channel subscription below so a `resyncToken` bump just
  // refetches the rows without also tearing down and rebuilding the
  // realtime channel.
  useEffect(() => {
    if (!conversationId) {
      setReactions([]);
      return;
    }
    const supabase = createClient();
    let cancelled = false;

    (async () => {
      const { data, error } = await supabase
        .from('message_reactions')
        .select('*')
        .eq('conversation_id', conversationId);
      if (cancelled) return;
      if (error) {
        console.error('Failed to fetch reactions:', error);
        return;
      }
      setReactions((data as MessageReaction[]) ?? []);
    })();

    return () => {
      cancelled = true;
    };
  }, [conversationId, resyncToken]);

  // Reactions realtime subscription per conversation. Subscribing here
  // (not at the page level) keeps the channel scoped to the visible
  // conversation and avoids cross-conversation chatter on a busy inbox.
  useEffect(() => {
    if (!conversationId) return;
    const supabase = createClient();

    const channel = supabase
      .channel(`reactions:${conversationId}`)
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as MessageReaction;
          setReactions((prev) => {
            if (prev.some((r) => r.id === row.id)) return prev;
            // Swap any matching optimistic temp row for the real one so
            // the pill doesn't double up after a successful POST.
            const tempIdx = prev.findIndex(
              (r) =>
                r.id.startsWith('temp-') &&
                r.message_id === row.message_id &&
                r.actor_type === row.actor_type &&
                r.actor_id === row.actor_id
            );
            if (tempIdx >= 0) {
              const copy = prev.slice();
              copy[tempIdx] = row;
              return copy;
            }
            return [...prev, row];
          });
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const row = payload.new as MessageReaction;
          setReactions((prev) => prev.map((r) => (r.id === row.id ? row : r)));
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'DELETE',
          schema: 'public',
          table: 'message_reactions',
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const old = payload.old as Partial<MessageReaction>;
          if (!old?.id) return;
          setReactions((prev) => prev.filter((r) => r.id !== old.id));
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [conversationId]);

  // Clear any in-progress reply draft when the active conversation changes —
  // a quote pulled from conversation A shouldn't bleed into conversation B.
  useEffect(() => {
    setReplyTo(null);
  }, [conversationId]);

  // Reset the server-side unread_count to 0 whenever an unread count
  // surfaces on the active conversation — covers both (a) opening a
  // conversation that had unread messages and (b) new messages arriving
  // while the user? is already viewing the thread (webhook server-bumps
  // unread_count to N+1; the realtime UPDATE propagates it into the
  // client, which re-runs this effect and flips it back to 0).
  //
  // Guarding on hasUnread prevents the eq-update loop: once unread_count
  // is 0 the condition is false, so no further UPDATE is issued.
  useEffect(() => {
    if (!conversationId || !hasUnread) return;
    void fetch('/api/inbox/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: conversationId }),
    }).then((response) => {
      if (!response.ok) console.error('Falha ao zerar mensagens não lidas');
    });
  }, [conversationId, hasUnread]);

  // Auto-scroll to bottom on new messages
  useEffect(() => {
    if (scrollRef.current) {
      const el = scrollRef.current;
      el.scrollTop = el.scrollHeight;
    }
  }, [messages]);

  const handleSend = useCallback(
    async (text: string, replyToId?: string) => {
      if (!conversation) return;

      const tempId = `temp-${Date.now()}`;

      // Optimistic update — shows the message immediately with "sending" status
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        sender_id: user?.id,
        content_type: 'text',
        content_text: text,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'text',
            content_text: text,
            reply_to_message_id: replyToId,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error('Failed to send message:', reason);
          toast.error(`Falha ao enviar: ${reason}`);
          // Mark the optimistic bubble as failed so the user? sees what happened
          onUpdateMessage(tempId, { status: 'failed' });
          return;
        }

        // Success — the realtime INSERT event will replace the temp bubble
        // with the real DB row. If realtime hasn't arrived yet, at least
        // flip status to 'sent' so the UI stops showing "sending".
        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send message:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Falha ao enviar: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  const handleSendMedia = useCallback(
    async (payload: SendMediaPayload) => {
      if (!conversation) return;

      // Documents show their filename in our own bubble (and to the
      // recipient as the Meta caption when no caption was typed); other
      // kinds user? the caption as-is. Audio carries no caption.
      const contentText =
        payload.kind === 'document'
          ? payload.caption || payload.filename || 'Document'
          : payload.caption;

      const tempId = `temp-${Date.now()}`;
      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        sender_id: user?.id,
        content_type: payload.kind,
        content_text: contentText,
        media_url: payload.mediaUrl,
        status: 'sending',
        created_at: new Date().toISOString(),
        reply_to_message_id: payload.replyToId,
      };
      onNewMessage(optimisticMsg);
      setReplyTo(null);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: payload.kind,
            media_url: payload.mediaUrl,
            content_text: contentText,
            filename: payload.filename,
            reply_to_message_id: payload.replyToId,
          }),
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = data?.error || `HTTP ${res.status}`;
          console.error('Failed to send media:', reason);
          toast.error(`Falha ao enviar: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          // The upload never reached the recipient — GC the orphaned
          // object rather than leaving it in the public bucket forever.
          void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
            () => {}
          );
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send media:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Falha ao enviar: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
        void deleteAccountMedia(CHAT_MEDIA_BUCKET, payload.path).catch(
          () => {}
        );
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  const handleStatusChange = useCallback(
    async (status: ConversationStatus) => {
      if (!conversation) return;

      const supabase = createClient();
      await supabase
        .from('conversations')
        .update({ status })
        .eq('id', conversation.id);

      onStatusChange(conversation.id, status);
    },
    [conversation, onStatusChange]
  );

  const handleOpenTemplates = useCallback(() => {
    setTemplateModalOpen(true);
  }, []);

  const handleGenerateAi = useCallback(async () => {
    if (!conversation) return null;
    try {
      const response = await fetch('/api/ai/suggest-reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          conversation_id: conversation.id,
          agent_id: selectedAiAgentId,
        }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast.error(body.error ?? 'Não foi possível gerar uma resposta');
        return null;
      }
      toast.success(`Sugestão criada por ${body.agent_name}`);
      return body.suggestion as string;
    } catch {
      toast.error('Falha de rede ao consultar a IA');
      return null;
    }
  }, [conversation, selectedAiAgentId]);

  const handleAiAgentChange = useCallback(
    async (agentId: string | null) => {
      if (!conversation || !accountId) return;
      const previous = selectedAiAgentId;
      const previousMode = aiMode;
      setSelectedAiAgentId(agentId);
      setAiMode(agentId ? 'assist' : 'off');
      const { error } = await createClient()
        .from('conversation_ai_settings')
        .upsert(
          {
            account_id: accountId,
            conversation_id: conversation.id,
            agent_id: agentId,
            mode: agentId ? 'assist' : 'off',
          },
          { onConflict: 'conversation_id' }
        );
      if (error) {
        setSelectedAiAgentId(previous);
        setAiMode(previousMode);
        toast.error('Não foi possível alterar o agente da conversa');
      } else {
        toast.success(
          agentId
            ? 'Agente vinculado à conversa'
            : 'Copiloto desativado nesta conversa'
        );
      }
    },
    [conversation, selectedAiAgentId, aiMode, accountId]
  );

  const handleAiModeChange = useCallback(
    async (mode: 'assist' | 'auto') => {
      if (!conversation || !accountId || !selectedAiAgentId) return;
      const previous = aiMode;
      setAiMode(mode);
      const { error } = await createClient()
        .from('conversation_ai_settings')
        .upsert(
          {
            account_id: accountId,
            conversation_id: conversation.id,
            agent_id: selectedAiAgentId,
            mode,
          },
          { onConflict: 'conversation_id' }
        );
      if (error) {
        setAiMode(previous);
        toast.error('Não foi possível alterar o modo da IA');
      } else {
        toast.success(
          mode === 'auto'
            ? 'Respostas automáticas ativadas nesta conversa'
            : 'Modo copiloto ativado'
        );
      }
    },
    [conversation, accountId, selectedAiAgentId, aiMode]
  );

  const activateAutoMode = useCallback(async () => {
    if (!conversation || !accountId || !selectedAiAgentId) return;
    if (autoSettings.active_hour_end <= autoSettings.active_hour_start) {
      toast.error('O horário final deve ser posterior ao inicial');
      return;
    }
    setSavingAutoSettings(true);
    const { error } = await createClient()
      .from('conversation_ai_settings')
      .upsert(
        {
          account_id: accountId,
          conversation_id: conversation.id,
          agent_id: selectedAiAgentId,
          mode: 'auto',
          timezone: 'America/Sao_Paulo',
          ...autoSettings,
        },
        { onConflict: 'conversation_id' }
      );
    setSavingAutoSettings(false);
    if (error) {
      toast.error('Não foi possível ativar as respostas automáticas');
      return;
    }
    setAiMode('auto');
    setAutoSettingsOpen(false);
    toast.success('Modo automático ativado com limites de segurança');
  }, [conversation, accountId, selectedAiAgentId, autoSettings]);

  const handleSendTemplate = useCallback(
    async (
      template: MessageTemplate,
      values: {
        body: string[];
        headerText?: string;
        buttonParams?: Record<number, string>;
      }
    ) => {
      if (!conversation) return;

      const renderedBody = renderTemplateBody(template.body_text, values.body);
      const tempId = `temp-${Date.now()}`;

      const optimisticMsg: Message = {
        id: tempId,
        conversation_id: conversation.id,
        sender_type: 'agent',
        sender_id: user?.id,
        content_type: 'template',
        content_text: renderedBody,
        template_name: template.name,
        status: 'sending',
        created_at: new Date().toISOString(),
      };
      onNewMessage(optimisticMsg);

      try {
        const res = await fetch('/api/whatsapp/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversation_id: conversation.id,
            message_type: 'template',
            template_name: template.name,
            template_language: template.language,
            // Structured params drive the new send-builder path
            // (header media + URL button substitution). Body values
            // are mirrored under both shapes so the route can fall
            // back if the template row isn't found locally.
            template_message_params: {
              body: values.body,
              headerText: values.headerText,
              buttonParams: values.buttonParams,
            },
            template_params: values.body,
            content_text: renderedBody,
          }),
        });

        const payload = await res.json().catch(() => ({}));

        if (!res.ok) {
          const reason = payload?.error || `HTTP ${res.status}`;
          console.error('Failed to send template:', reason);
          toast.error(`Falha ao enviar template: ${reason}`);
          onUpdateMessage(tempId, { status: 'failed' });
          return;
        }

        onUpdateMessage(tempId, { status: 'sent' });
      } catch (err) {
        console.error('Failed to send template:', err);
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Falha ao enviar template: ${reason}`);
        onUpdateMessage(tempId, { status: 'failed' });
      }
    },
    [conversation, onNewMessage, onUpdateMessage]
  );

  // Build a quick id → Message map so reply quotes can be rendered without
  // an extra fetch — the thread already holds the full conversation.
  const messagesById = useMemo(() => {
    const map = new Map<string, Message>();
    for (const m of messages) map.set(m.id, m);
    return map;
  }, [messages]);

  // Bucket reactions by their target message_id for O(1) per-bubble lookup.
  const reactionsByMessageId = useMemo(() => {
    const map = new Map<string, MessageReaction[]>();
    for (const r of reactions) {
      const bucket = map.get(r.message_id);
      if (bucket) bucket.push(r);
      else map.set(r.message_id, [r]);
    }
    return map;
  }, [reactions]);

  const contactDisplayName = contact?.name || contact?.phone || 'Customer';

  // Author label for a quoted message: "You" when we sent the parent,
  // contact name when the customer sent it.
  const authorLabelFor = useCallback(
    (m: Message): string => {
      const isAgentMsg = m.sender_type === 'agent' || m.sender_type === 'bot';
      return isAgentMsg ? 'Você' : contactDisplayName;
    },
    [contactDisplayName]
  );

  const handleStartReply = useCallback(
    (msg: Message) => {
      setReplyTo({
        id: msg.id,
        authorLabel: authorLabelFor(msg),
        preview: buildReplyPreview(msg),
      });
    },
    [authorLabelFor]
  );

  // Single reaction-set primitive. emoji === "" removes; otherwise adds/swaps.
  // The "toggle" semantic (pill click) is computed at the call site where the
  // current reactions for the bubble are already in scope — keeps this
  // function dependency-free w.r.t. the reaction list.
  const postReaction = useCallback(
    async (messageId: string, emoji: string) => {
      if (!user?.id || !conversation) {
        console.warn('[reactions] missing user? or conversation');
        return;
      }
      if (messageId.startsWith('temp-')) {
        toast.error('Aguarde a mensagem terminar de enviar');
        return;
      }

      const convId = conversation.id;
      const userId = user?.id;
      let snapshot: MessageReaction[] = [];

      // Functional updater — captures the freshest reactions list, never a
      // stale closure. Snapshot stored for rollback on POST failure.
      setReactions((prev) => {
        snapshot = prev;
        const own = prev.find(
          (r) =>
            r.message_id === messageId &&
            r.actor_type === 'agent' &&
            r.actor_id === userId
        );
        if (emoji === '') return own ? prev.filter((r) => r !== own) : prev;
        if (own) return prev.map((r) => (r === own ? { ...own, emoji } : r));
        return [
          ...prev,
          {
            id: `temp-${Date.now()}`,
            message_id: messageId,
            conversation_id: convId,
            actor_type: 'agent',
            actor_id: userId,
            emoji,
            created_at: new Date().toISOString(),
          },
        ];
      });

      try {
        const res = await fetch('/api/whatsapp/react', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message_id: messageId, emoji }),
        });
        if (!res.ok) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(payload?.error || `HTTP ${res.status}`);
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'network error';
        toast.error(`Reaction failed: ${reason}`);
        setReactions(snapshot);
      }
    },
    [conversation, user?.id]
  );

  const handleAssignChange = useCallback(
    async (agentId: string | null) => {
      if (!conversation) return;

      const supabase = createClient();
      const { error } = await supabase
        .from('conversations')
        .update({ assigned_agent_id: agentId })
        .eq('id', conversation.id);

      if (error) {
        console.error('Failed to update assignment:', error);
        toast.error('Não foi possível alterar o responsável');
        return;
      }

      onAssignChange(conversation.id, agentId);
    },
    [conversation, onAssignChange]
  );

  const scheduleQuickFollowup = useCallback(
    async (delayHours: number) => {
      if (!conversation) return;
      const response = await fetch('/api/ai/followups/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          conversation_id: conversation.id,
          delay_hours: delayHours,
          agent_id: selectedAiAgentId,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        toast.error(data.error || 'Não foi possível agendar o follow-up');
        return;
      }
      toast.success(
        `Follow-up agendado para ${new Date(data.next_run_at).toLocaleString('pt-BR')}`
      );
    },
    [conversation, selectedAiAgentId]
  );

  const activeFollowupDelays = aiAgents.find(
    (agent) => agent.id === selectedAiAgentId
  )?.followup_quick_delays ??
    aiAgents[0]?.followup_quick_delays ?? [1, 24, 72];
  const followupDelayLabel = (hours: number) => {
    if (hours === 1) return 'Daqui a 1 hora';
    if (hours === 24) return 'Amanhã';
    if (hours % 24 === 0) return `Daqui a ${hours / 24} dias`;
    return `Daqui a ${hours} horas`;
  };

  // Empty state — same WhatsApp-style doodle background as the active
  // thread below, so swapping between empty/selected doesn't change the
  // pattern under the user?'s eye.
  if (!conversation || !contact) {
    return (
      <div
        className={cn(
          'flex flex-1 flex-col items-center justify-center',
          DOODLE_BG_CLASSES
        )}
      >
        <div className="bg-muted flex h-16 w-16 items-center justify-center rounded-full">
          <MessageSquare className="text-muted-foreground h-8 w-8" />
        </div>
        <h3 className="text-muted-foreground mt-4 text-sm font-medium">
          Selecione uma conversa
        </h3>
        <p className="text-muted-foreground mt-1 text-xs">
          Escolha uma conversa à esquerda para começar a trocar mensagens
        </p>
      </div>
    );
  }

  const savedName = contact.name?.trim();
  const displayName =
    savedName && !['você', 'you'].includes(savedName.toLowerCase())
      ? savedName
      : contact.phone;
  const finalDisplayName = whatsappContactDisplayName(
    displayName,
    contact.phone
  );
  const displayPhone =
    formatBrazilianPhone(contact.phone) || 'Número não disponibilizado';
  const messageGroups = groupMessagesByDate(messages);
  const currentStatus = STATUS_OPTIONS.find(
    (s) => s.value === conversation.status
  );
  const assignedAgentId = conversation.assigned_agent_id ?? null;
  const currentAssignee = profiles.find((p) => p.user_id === assignedAgentId);
  const assignableProfiles =
    profile?.account_role === 'agent'
      ? profiles.filter((candidate) => candidate.user_id === user?.id)
      : profiles;
  const assignLabel = assignedAgentId
    ? (currentAssignee?.full_name ?? 'Responsável')
    : profile?.account_role === 'agent'
      ? 'Assumir'
      : 'Atribuir';

  return (
    // `min-w-0` is load-bearing: the page already puts min-w-0 on the
    // thread's flex *wrapper* (issue #165), but this root keeps the
    // default `min-width: auto`, so a single wide message (long unbroken
    // URL/word) expands the whole thread past its flex share and the chat
    // paints on top of the contact sidebar at lg+ — outgoing bubbles get
    // clipped and the hover toolbar overlaps the Tags panel. Letting the
    // root shrink lets the bubbles' break-words / max-w caps apply.
    // Issue #257.
    <div className={cn('flex min-w-0 flex-1 flex-col', DOODLE_BG_CLASSES)}>
      {/* Header — solid card surface sits on top of the doodle so the
          name/avatar/dropdowns stay legible. */}
      <div className="border-border bg-card flex items-center justify-between gap-2 border-b px-3 py-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2 sm:gap-3">
          {/* Back-to-list button — mobile only. Hidden on lg+ where the
              conversation list is always visible next to the thread. */}
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Voltar para conversas"
              className="text-muted-foreground hover:bg-muted hover:text-foreground flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md lg:hidden"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center overflow-hidden rounded-full bg-emerald-400 text-sm font-bold text-emerald-950">
            {contact.avatar_url ? (
              <img
                src={contact.avatar_url}
                alt={finalDisplayName}
                className="h-full w-full object-cover"
              />
            ) : (
              finalDisplayName
                .split(/\s+/)
                .filter(Boolean)
                .slice(0, 2)
                .map((part) => part.charAt(0).toUpperCase())
                .join('') || 'WA'
            )}
          </div>
          <div className="min-w-0">
            <h2 className="text-foreground truncate text-sm font-semibold">
              {finalDisplayName}
            </h2>
            <p className="text-muted-foreground truncate text-xs">
              {displayPhone}
            </p>
            {(() => { const o = origemDoLead(contact); return o ? (
              <span className="mt-0.5 inline-flex gap-1"><span className={`rounded-full px-1.5 py-0.5 text-[9px] font-medium ${o.classeTipo}`}>{o.tipo}</span><span className={`rounded-full px-1.5 py-0.5 text-[9px] font-medium ${o.classe}`}>{o.rotulo}</span></span>
            ) : null; })()}
            <div className="mt-1 flex flex-wrap gap-1">
              {contact.lead_temperature && (
                <span className="bg-amber-500/10 text-amber-300 inline-flex rounded-full px-1.5 py-0.5 text-[9px] font-medium">
                  {contact.lead_temperature.charAt(0).toUpperCase() +
                    contact.lead_temperature.slice(1)}
                </span>
              )}
              {contact.response_time_bucket && (
                <span className="bg-cyan-500/10 text-cyan-300 inline-flex rounded-full px-1.5 py-0.5 text-[9px] font-medium">
                  Resposta: {contact.response_time_bucket}
                </span>
              )}
            </div>
          </div>
          {/* Session timer badge — hidden on the narrowest phones so
              the name + back arrow keep their room. */}
          {officialMetaConnected && (
            <Badge
              variant="outline"
              className={cn(
                'border-border ml-1 hidden gap-1 text-[10px] sm:ml-2 sm:inline-flex',
                sessionInfo.expired ? 'text-red-400' : 'text-primary'
              )}
            >
              <Clock className="h-3 w-3" />
              {sessionInfo.remaining}
            </Badge>
          )}
        </div>

        <div className="flex items-center gap-2">
          <Link
            href={`/pipelines?new=1&contact=${contact.id}`}
            title="Cadastrar venda para este cliente"
            className="bg-primary/10 text-primary hover:bg-primary/20 inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs font-medium"
          >
            <BadgeDollarSign className="h-3.5 w-3.5" />
            <span className="hidden xl:inline">Nova Venda</span>
          </Link>
          <DropdownMenu>
            <DropdownMenuTrigger
              title="Agendar follow-up"
              className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs"
            >
              <CalendarClock className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">Follow-up</span>
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-border bg-popover"
            >
              {activeFollowupDelays.map((hours) => (
                <DropdownMenuItem
                  key={hours}
                  onClick={() => void scheduleQuickFollowup(hours)}
                >
                  {followupDelayLabel(hours)}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <DropdownMenu>
            <DropdownMenuTrigger
              title="Agente de IA da conversa"
              className={cn(
                'hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                selectedAiAgentId
                  ? aiMode === 'auto'
                    ? 'bg-emerald-500/10 text-emerald-400'
                    : 'bg-primary/10 text-primary'
                  : 'text-muted-foreground'
              )}
            >
              <Bot className="h-3.5 w-3.5" />
              <span className="hidden xl:inline">
                {aiAgents.find((agent) => agent.id === selectedAiAgentId)
                  ?.name ?? 'IA'}
                {aiMode === 'auto' ? ' · Auto' : ''}
              </span>
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-border bg-popover"
            >
              {aiAgents.length === 0 ? (
                <DropdownMenuItem disabled>
                  Nenhum agente ativo
                </DropdownMenuItem>
              ) : (
                aiAgents.map((agent) => (
                  <DropdownMenuItem
                    key={agent.id}
                    onClick={() => void handleAiAgentChange(agent.id)}
                  >
                    <span className="flex-1">
                      <span className="block">{agent.name}</span>
                      <span className="text-muted-foreground text-[10px]">
                        {agent.role}
                      </span>
                    </span>
                    {agent.id === selectedAiAgentId && (
                      <Check className="text-primary ml-3 h-3.5 w-3.5" />
                    )}
                  </DropdownMenuItem>
                ))
              )}
              {selectedAiAgentId && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => void handleAiModeChange('assist')}
                  >
                    <span className="flex-1">
                      <span className="block">Modo copiloto</span>
                      <span className="text-muted-foreground text-[10px]">
                        Sugere, mas você envia
                      </span>
                    </span>
                    {aiMode === 'assist' && (
                      <Check className="text-primary ml-3 h-3.5 w-3.5" />
                    )}
                  </DropdownMenuItem>
                  {canEditAi && (
                    <DropdownMenuItem onClick={() => setAutoSettingsOpen(true)}>
                      <span className="flex-1">
                        <span className="block text-emerald-400">
                          Modo automático
                        </span>
                        <span className="text-muted-foreground text-[10px]">
                          Responde com limites de segurança
                        </span>
                      </span>
                      {aiMode === 'auto' && (
                        <Check className="ml-3 h-3.5 w-3.5 text-emerald-400" />
                      )}
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() => void handleAiAgentChange(null)}
                    className="text-muted-foreground"
                  >
                    Desativar copiloto
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          {/* Contact-panel toggle — desktop only. The contact sidebar
              eats a chunk of horizontal width that crowds the thread on
              smaller laptops; this lets agents reclaim it when they just
              want to read and reply. Hidden on mobile, where the sidebar
              never renders as a permanent panel anyway. Issue #258. */}
          {onToggleContactPanel && (
            <button
              type="button"
              onClick={onToggleContactPanel}
              aria-label={
                contactPanelOpen
                  ? 'Ocultar painel do contato'
                  : 'Mostrar painel do contato'
              }
              aria-pressed={contactPanelOpen}
              title={contactPanelOpen ? 'Ocultar contato' : 'Mostrar contato'}
              className={cn(
                'hover:bg-muted hover:text-foreground hidden h-7 w-7 items-center justify-center rounded-md transition-colors lg:inline-flex',
                contactPanelOpen ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              {contactPanelOpen ? (
                <PanelRightClose className="h-4 w-4" />
              ) : (
                <PanelRightOpen className="h-4 w-4" />
              )}
            </button>
          )}

          {/* Manual refresh — forces a refetch of the messages + the
              conversation list (the parent bumps its resyncToken). Useful
              when realtime missed an event or the agent just wants to be
              sure nothing's stale. Only rendered when the parent wires
              up `onRefresh`. */}
          {onRefresh && (
            <button
              type="button"
              onClick={handleRefreshClick}
              disabled={isRefreshing}
              aria-label="Atualizar conversa"
              title="Atualizar"
              className={cn(
                'text-muted-foreground hover:bg-muted hover:text-foreground inline-flex h-7 w-7 items-center justify-center rounded-md transition-colors disabled:opacity-60'
              )}
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')}
              />
            </button>
          )}

          {/* Status dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                'hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                currentStatus?.color ?? 'text-muted-foreground'
              )}
            >
              {currentStatus?.label ?? 'Status'}
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-border bg-popover"
            >
              {STATUS_OPTIONS.map((opt) => (
                <DropdownMenuItem
                  key={opt.value}
                  onClick={() => handleStatusChange(opt.value)}
                  className={cn('text-sm', opt.color)}
                >
                  {opt.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          {/* Assign dropdown */}
          <DropdownMenu>
            <DropdownMenuTrigger
              className={cn(
                'hover:bg-muted inline-flex h-7 items-center justify-center gap-1 rounded-md px-2 text-xs',
                assignedAgentId ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <UserPlus className="h-3 w-3" />
              <span className="hidden sm:inline">{assignLabel}</span>
              <ChevronDown className="h-3 w-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="border-border bg-popover"
            >
              {assignableProfiles.length === 0 ? (
                <DropdownMenuItem
                  disabled
                  className="text-muted-foreground text-sm"
                >
                  Nenhum colega disponível
                </DropdownMenuItem>
              ) : (
                assignableProfiles.map((p) => {
                  const isSelected = p.user_id === assignedAgentId;
                  return (
                    <DropdownMenuItem
                      key={p.id}
                      onClick={() => handleAssignChange(p.user_id)}
                      className={cn(
                        'text-sm',
                        isSelected ? 'text-primary' : 'text-popover-foreground'
                      )}
                    >
                      <span className="flex-1">
                        {p.full_name}
                        {p.user_id === user?.id ? ' (eu)' : ''}
                      </span>
                      {isSelected && <Check className="ml-2 h-3 w-3" />}
                    </DropdownMenuItem>
                  );
                })
              )}
              {assignedAgentId && profile?.account_role !== 'agent' && (
                <>
                  <DropdownMenuSeparator className="bg-border" />
                  <DropdownMenuItem
                    onClick={() => handleAssignChange(null)}
                    className="text-muted-foreground text-sm"
                  >
                    Remover atribuição
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Messages Area */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-4">
        {loading ? (
          <div className="flex items-center justify-center py-12">
            <div className="border-primary h-5 w-5 animate-spin rounded-full border-2 border-t-transparent" />
          </div>
        ) : messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-12">
            <p className="text-muted-foreground text-sm">
              Nenhuma mensagem ainda
            </p>
            <p className="text-muted-foreground text-xs">
              Envie um template para iniciar a conversa
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {messageGroups.map((group) => (
              <div key={group.date}>
                {/* Date separator */}
                <div className="mb-4 flex items-center justify-center">
                  <span className="bg-muted text-muted-foreground rounded-full px-3 py-1 text-[10px] font-medium">
                    {formatDateSeparator(group.date)}
                  </span>
                </div>
                {/* Messages */}
                <div className="space-y-2">
                  {group.messages.map((msg) => {
                    const parent = msg.reply_to_message_id
                      ? messagesById.get(msg.reply_to_message_id)
                      : null;
                    const reply = parent
                      ? {
                          authorLabel: authorLabelFor(parent),
                          preview: buildReplyPreview(parent),
                        }
                      : null;
                    const msgReactions = reactionsByMessageId.get(msg.id);
                    // Toggle is computed at the call site — `msgReactions`
                    // and `user?.id` are already in scope, no extra hook.
                    const handlePillToggle = (emoji: string) => {
                      const own = msgReactions?.find(
                        (r) =>
                          r.actor_type === 'agent' && r.actor_id === user?.id
                      );
                      const next = own?.emoji === emoji ? '' : emoji;
                      void postReaction(msg.id, next);
                    };
                    return (
                      <MessageActions
                        key={msg.id}
                        message={msg}
                        onReply={() => handleStartReply(msg)}
                        onReact={(emoji) => {
                          if (emoji) void postReaction(msg.id, emoji);
                        }}
                      >
                        <MessageBubble
                          message={msg}
                          senderLabel={
                            msg.sender_type === 'bot'
                              ? 'Enviado pela IA'
                              : msg.sender_type === 'agent'
                                ? (msg.sender_id
                                    ? `Enviado por ${profiles.find((profile) => profile.user_id === msg.sender_id)?.full_name || 'Atendente'}`
                                    : `Enviado pelo celular${assignedAgentId && profiles.find((profile) => profile.user_id === assignedAgentId)?.full_name ? ` · responsável: ${profiles.find((profile) => profile.user_id === assignedAgentId)?.full_name}` : ''}`)
                                : undefined
                          }
                          reply={reply}
                          reactions={msgReactions}
                          currentUserId={user?.id}
                          onToggleReaction={handlePillToggle}
                        />
                      </MessageActions>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Composer */}
      <MessageComposer
        sessionExpired={officialMetaConnected && sessionInfo.expired}
        onSend={handleSend}
        onSendMedia={handleSendMedia}
        onOpenTemplates={handleOpenTemplates}
        onGenerateAi={selectedAiAgentId ? handleGenerateAi : undefined}
        replyTo={replyTo}
        onClearReply={() => setReplyTo(null)}
      />

      <TemplatePicker
        open={templateModalOpen}
        onOpenChange={setTemplateModalOpen}
        onSelect={handleSendTemplate}
      />

      <Dialog open={autoSettingsOpen} onOpenChange={setAutoSettingsOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Bot className="h-5 w-5 text-emerald-400" /> Ativar respostas
              automáticas
            </DialogTitle>
            <DialogDescription>
              O agente selecionado poderá responder este contato sem revisão
              humana, respeitando os limites abaixo.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div>
              <Label htmlFor="auto-limit">
                Máximo de respostas em 24 horas
              </Label>
              <Input
                id="auto-limit"
                type="number"
                min={1}
                max={20}
                value={autoSettings.max_auto_replies_24h}
                onChange={(event) =>
                  setAutoSettings((current) => ({
                    ...current,
                    max_auto_replies_24h: Math.min(
                      20,
                      Math.max(1, Number(event.target.value))
                    ),
                  }))
                }
                className="mt-1.5"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="auto-start">Início</Label>
                <Input
                  id="auto-start"
                  type="number"
                  min={0}
                  max={23}
                  value={autoSettings.active_hour_start}
                  onChange={(event) =>
                    setAutoSettings((current) => ({
                      ...current,
                      active_hour_start: Math.min(
                        23,
                        Math.max(0, Number(event.target.value))
                      ),
                    }))
                  }
                  className="mt-1.5"
                />
              </div>
              <div>
                <Label htmlFor="auto-end">Término</Label>
                <Input
                  id="auto-end"
                  type="number"
                  min={1}
                  max={24}
                  value={autoSettings.active_hour_end}
                  onChange={(event) =>
                    setAutoSettings((current) => ({
                      ...current,
                      active_hour_end: Math.min(
                        24,
                        Math.max(1, Number(event.target.value))
                      ),
                    }))
                  }
                  className="mt-1.5"
                />
              </div>
            </div>
            <p className="text-muted-foreground -mt-2 text-xs">
              Horário de Brasília · America/Sao_Paulo
            </p>
            <label className="border-border bg-muted/30 flex items-center justify-between rounded-xl border p-3">
              <span>
                <strong className="block text-sm">
                  Pausar quando houver responsável
                </strong>
                <span className="text-muted-foreground text-xs">
                  A IA não responde conversas atribuídas a uma pessoa.
                </span>
              </span>
              <Switch
                checked={autoSettings.require_unassigned}
                onCheckedChange={(value) =>
                  setAutoSettings((current) => ({
                    ...current,
                    require_unassigned: value,
                  }))
                }
              />
            </label>
            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 p-3 text-xs leading-relaxed text-amber-200">
              Se a API falhar, o sistema interrompe o modo automático e retorna
              a conversa para o copiloto.
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setAutoSettingsOpen(false)}
            >
              Cancelar
            </Button>
            <Button
              onClick={() => void activateAutoMode()}
              disabled={savingAutoSettings}
              className="bg-emerald-600 text-white hover:bg-emerald-500"
            >
              {savingAutoSettings ? 'Ativando...' : 'Confirmar e ativar'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
