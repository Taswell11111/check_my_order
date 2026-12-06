export interface FollowUpTicketMailtoInput {
  supportEmail?: string | null;
  fallbackMailtoHref?: string;
  ticketNumber?: string | null;
  orderNumber: string;
  topicLabel?: string | null;
  reason?: string | null;
  missingItemsSummary?: string | null;
  customerNotes?: string | null;
}

export function buildFollowUpTicketMailtoHref(input: FollowUpTicketMailtoInput): string {
  const fallbackHref = (input.fallbackMailtoHref || '').trim();
  const mailtoMatch = fallbackHref.match(/^mailto:([^?]*)/i);
  const recipient = (
    input.supportEmail ||
    (mailtoMatch ? mailtoMatch[1] : '') ||
    ''
  ).trim();

  const cleanTicket = (input.ticketNumber || '').trim();
  const subject = cleanTicket
    ? `Customer Enquiry Portal: ${cleanTicket}`
    : `Customer Enquiry Portal: Order ${input.orderNumber}`;

  const bodyLines = [
    `Order number: ${input.orderNumber}`,
    cleanTicket ? `Freshdesk ticket: ${cleanTicket}` : null,
    input.topicLabel ? `Topic: ${input.topicLabel}` : null,
    input.reason ? `Issue details: ${input.reason}` : null,
    input.missingItemsSummary ? `Missing item notice(s): ${input.missingItemsSummary}` : null,
    input.customerNotes?.trim() ? `Customer notes: ${input.customerNotes.trim()}` : null,
  ].filter((line): line is string => Boolean(line));

  return `mailto:${recipient}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(
    bodyLines.join('\n')
  )}`;
}
