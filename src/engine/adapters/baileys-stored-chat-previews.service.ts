/**
 * Every spelling a stored row can name an account's own side by (`to` of a received message, `from` of a
 * sent one): its JID in either dialect, and the bare digits of an API send stored before 0.27.0. The `me`
 * placeholder of a send stored before the number was known names no account and is not among them. Every
 * reader that keeps only the rows of the account a session is linked to takes its spellings from here.
 */
export function ownAccountIds(phone: string): string[] {
  return [`${phone}@c.us`, `${phone}@s.whatsapp.net`, phone];
}
