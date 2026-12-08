-- Mensagens enviadas pelo celular (Evolution, fromMe) estavam gravadas como se fossem do dono da conta.
-- Corrige as antigas: quando o dono nunca entrou no CRM, nenhuma mensagem "dele" saiu pelo CRM.
update public.messages m
set sender_id = null
from public.conversations c
join public.accounts a on a.id = c.account_id
join auth.users u on u.id = a.owner_user_id
where m.conversation_id = c.id
  and m.sender_type = 'agent'
  and m.sender_id = a.owner_user_id
  and u.last_sign_in_at is null;
