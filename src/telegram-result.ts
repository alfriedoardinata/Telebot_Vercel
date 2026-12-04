export async function sendCheckResult(
  token: string,
  chatId: number,
  text: string,
  document?: string,
  replyMarkup?: unknown
): Promise<void> {
  const form = document === undefined ? undefined : new FormData();
  if (form && document !== undefined) {
    form.set('chat_id', String(chatId));
    form.set('caption', text);
    form.set('document', new Blob([document], { type: 'text/plain;charset=utf-8' }), 'getcontact-tags.txt');
    if (replyMarkup) {
      form.set('reply_markup', JSON.stringify(replyMarkup));
    }
  }
  const response = await fetch(`https://api.telegram.org/bot${token}/${form ? 'sendDocument' : 'sendMessage'}`, {
    method: 'POST', ...(form ? {} : { headers: { 'Content-Type': 'application/json' } }),
    body: form ?? JSON.stringify({
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(replyMarkup ? { reply_markup: replyMarkup } : {})
    }),
    signal: AbortSignal.timeout(8000), redirect: 'error'
  });
  const body: unknown = await response.json();
  if (!response.ok || !body || typeof body !== 'object' || !('ok' in body) || body.ok !== true) {
    throw new Error('Telegram delivery failed');
  }
}
