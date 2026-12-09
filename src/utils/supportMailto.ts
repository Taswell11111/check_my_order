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

function extractSupportRecipient(
  supportEmail?: string | null,
  fallbackMailtoHref?: string
): string {
  const fallbackHref = (fallbackMailtoHref || '').trim();
  const mailtoMatch = fallbackHref.match(/^mailto:([^?]*)/i);
  return (supportEmail || (mailtoMatch ? mailtoMatch[1] : '') || '').trim();
}

export function buildFollowUpTicketMailtoHref(input: FollowUpTicketMailtoInput): string {
  const recipient = extractSupportRecipient(input.supportEmail, input.fallbackMailtoHref);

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

export function buildReplyDirectlyMailtoHref(input: {
  supportEmail?: string | null;
  fallbackMailtoHref?: string;
  ticketNumber?: string | null;
  orderNumber: string;
}): string {
  const recipient = extractSupportRecipient(input.supportEmail, input.fallbackMailtoHref);
  const cleanTicket = (input.ticketNumber || '').trim();
  const subject = cleanTicket
    ? `Customer Enquiry Portal | Order ${input.orderNumber} (${cleanTicket})`
    : `Customer Enquiry Portal | Order ${input.orderNumber}`;

  const bodyLines = [
    `Order number: ${input.orderNumber}`,
    cleanTicket ? `Freshdesk ticket: ${cleanTicket}` : null,
    '',
    'Hi Jeep Apparel Support Team,',
    '',
  ].filter((line): line is string => line !== null);

  return `mailto:${recipient}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(
    bodyLines.join('\n')
  )}`;
}

export function buildShipmentReviewMailtoHref(input: {
  supportEmail?: string | null;
  fallbackMailtoHref?: string;
  orderNumber: string;
}): string | null {
  const recipient = extractSupportRecipient(input.supportEmail, input.fallbackMailtoHref);
  if (!recipient || !recipient.includes('@')) {
    return null;
  }

  const verifiedOrderNumber = input.orderNumber.trim();
  const subject = `Customer Query Portal | Shipment review | Order ${verifiedOrderNumber}`;
  const body = [
    'Hi Jeep Apparel Support,',
    '',
    `I checked order ${verifiedOrderNumber} in the Customer Query Portal, but tracking isn’t available. Could you please review the shipment and let me know the next steps?`,
    '',
    'Thank you',
  ].join('\n');

  return `mailto:${recipient}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}
