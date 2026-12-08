-- Mensagens enviadas pelo celular (Evolution, fromMe) estavam gravadas como se fossem do dono da conta.
-- Corrige as antigas da Chapecó: a Daiane (dona da conta) nunca mandou mensagem pelo CRM.
update public.messages m
set sender_id = null
from public.conversations c
join public.accounts a on a.id = c.account_id
where m.conversation_id = c.id
  and a.id = 'fcc0efe5-5bfb-41e8-a000-9fe46ce7f0c4'
  and m.sender_type = 'agent'
  and m.sender_id = a.owner_user_id;
