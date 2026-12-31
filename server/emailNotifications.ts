export interface ResendEmailRequest {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
}

export type ResendEmailResult =
  | { sent: true }
  | { sent: false; reason: 'http'; status: number }
  | { sent: false; reason: 'network' };

export async function sendResendEmail(
  email: ResendEmailRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<ResendEmailResult> {
  try {
    const response = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${email.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: email.from,
        to: [email.to],
        subject: email.subject,
        text: email.text,
      }),
      signal: AbortSignal.timeout(10000),
    });
    return response.ok
      ? { sent: true }
      : { sent: false, reason: 'http', status: response.status };
  } catch {
    return { sent: false, reason: 'network' };
  }
}

export function buildPatientAppointmentEmail(options: {
  clinicName: string;
  phone: string;
  reference: string;
  date: string;
  timeSlot: string;
  address: string;
  slipUrl: string;
  cancelled?: boolean;
}): { subject: string; text: string } {
  const subject = options.cancelled
    ? `Appointment cancelled — ${options.clinicName}`
    : `Appointment confirmed — ${options.clinicName}`;
  const stateLine = options.cancelled
    ? 'Your appointment has been cancelled and the time slot has been released.'
    : 'Your appointment is confirmed.';

  return {
    subject,
    text: [
      options.clinicName,
      '',
      stateLine,
      '',
      `Reference: ${options.reference}`,
      `Date: ${options.date}`,
      `Clinic-assigned time: ${options.timeSlot}`,
      `Clinic address: ${options.address}`,
      '',
      `Appointment slip: ${options.slipUrl}`,
      `For help, call ${options.phone}.`,
      '',
      'This email contains appointment logistics only. Contact the clinic if you need to change your appointment.',
    ].join('\n'),
  };
}
