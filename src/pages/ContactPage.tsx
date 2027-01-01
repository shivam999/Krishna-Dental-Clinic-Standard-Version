import { lazy, Suspense, useId, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  Calendar,
  CheckCircle2,
  Clock,
  Mail,
  MapPin,
  Navigation,
  Phone,
  Send,
} from 'lucide-react';
import { CLINIC_INFO, type PageRoute } from '../data/clinic';
import { submitContactInquiry } from '../utils/bookingsApi';
import { validateAndNormalizeOptionalEmail } from '../utils/emailValidation';
import { ScrollReveal } from '../components/MotionPrimitives';
import { DoctorEmblem } from '../components/DoctorEmblem';
import { SocialLinks } from '../components/SocialLinks';

const ClinicDirectionsMap = lazy(() =>
  import('../components/ClinicDirectionsMap').then((m) => ({ default: m.ClinicDirectionsMap })),
);

interface ContactPageProps {
  onNavigate: (page: PageRoute, options?: { reason?: string; scrollToForm?: boolean }) => void;
}

export function ContactPage({ onNavigate }: ContactPageProps) {
  const uid = useId();
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{
    referenceId: string;
    clinicPhone: string;
  } | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setConfirmation(null);

    const trimmedName = name.trim();
    const digits = phone.replace(/\D/g, '');
    const normalizedPhone = digits.length === 12 && digits.startsWith('91') ? digits.slice(2) : digits;
    const trimmedEmail = email.trim();
    const trimmedSubject = subject.trim();
    const trimmedMessage = message.trim();

    if (trimmedName.length < 2) {
      setError('Please enter your name (at least 2 characters).');
      return;
    }
    if (!/^[6-9]\d{9}$/.test(normalizedPhone)) {
      setError('Please enter a valid 10-digit Indian mobile number.');
      return;
    }
    const emailValidation = validateAndNormalizeOptionalEmail(email);
    if (!emailValidation.ok) {
      setError(emailValidation.error);
      return;
    }
    if (trimmedSubject.length < 2) {
      setError('Please enter a brief subject for your inquiry.');
      return;
    }
    if (trimmedMessage.length < 10) {
      setError('Please enter your question or message (at least 10 characters).');
      return;
    }

    setSubmitting(true);
    const result = await submitContactInquiry({
      name: trimmedName,
      phone: normalizedPhone,
      email: trimmedEmail || undefined,
      subject: trimmedSubject,
      message: trimmedMessage,
    });
    setSubmitting(false);

    if (!result.ok) {
      setError(result.error);
      return;
    }

    setConfirmation({ referenceId: result.referenceId, clinicPhone: result.clinicPhone });
    setName('');
    setPhone('');
    setEmail('');
    setSubject('');
    setMessage('');
  };

  return (
    <>
      <section className="bg-primary-container text-on-primary-container py-gutter-lg md:py-gutter-xl">
        <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin flex flex-col gap-gutter-md">
          <span className="inline-flex items-center gap-1.5 font-label text-label-md text-on-primary-container tracking-wider uppercase">
            <DoctorEmblem variant="dark" className="w-6 h-6 shrink-0" />
            <span>
              {CLINIC_INFO.clinicName} · {CLINIC_INFO.locationRegion}
            </span>
          </span>
          <h1 className="font-display text-display-lg-mobile md:text-display-lg text-on-primary-container text-balance max-w-3xl">
            Contact &amp; Clinic Directions
          </h1>
          <p className="font-body text-body-md text-on-primary-container/95 max-w-2xl text-pretty">
            Reach {CLINIC_INFO.clinicName} in Chilakaluripet by phone, WhatsApp, email, or the
            inquiry form below. For urgent dental pain during clinic hours, please call directly.
          </p>
        </div>
      </section>

      <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin py-gutter-xl md:py-section flex flex-col gap-gutter-xl">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-gutter-lg md:gap-gutter-xl items-start">
          {/* Contact Form (7 cols) */}
          <ScrollReveal
            as="section"
            aria-labelledby={`${uid}-form-heading`}
            className="lg:col-span-7 glass-surface glass-sheen glass-ambient-glow rounded-2xl p-gutter-md md:p-gutter-xl"
          >
            <h2
              id={`${uid}-form-heading`}
              className="font-headline text-headline-md text-on-surface mb-1"
            >
              Send a Clinic Inquiry
            </h2>
            <p className="font-body text-body-sm text-on-surface-variant mb-gutter-md">
              Ask about clinic timings, directions, or general appointment guidance. To reserve a
              specific 30-minute slot immediately,{' '}
              <button
                type="button"
                onClick={() => onNavigate('booking', { scrollToForm: true })}
                className="text-primary underline font-medium hover:opacity-80 cursor-pointer"
              >
                book online
              </button>
              .
            </p>

            {error && (
              <div
                role="alert"
                className="mb-gutter-md rounded-xl border border-error/40 bg-error-container/40 text-on-error-container p-3.5 flex items-start gap-2.5 font-body text-body-sm"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
            )}

            {confirmation && (
              <div
                role="status"
                aria-live="polite"
                className="mb-gutter-md rounded-xl border border-primary/40 bg-primary/10 text-on-surface p-4 flex items-start gap-3 font-body text-body-sm"
              >
                <CheckCircle2 className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <div className="flex flex-col gap-1">
                  <strong className="font-semibold">
                    Inquiry received (Ref: {confirmation.referenceId})
                  </strong>
                  <span className="text-on-surface-variant">
                    For immediate assistance or same-day urgent care, call {confirmation.clinicPhone}.
                  </span>
                </div>
              </div>
            )}

            <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-gutter-md">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${uid}-name`} className="font-label text-label-md text-on-surface">
                    Full Name <span className="text-error">*</span>
                  </label>
                  <input
                    id={`${uid}-name`}
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Your name"
                    className="min-h-11 rounded-xl border border-outline bg-surface-container-lowest px-3.5 py-2.5 text-base md:text-sm text-on-surface focus-visible:outline-3 focus-visible:outline-focus-ring"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${uid}-phone`} className="font-label text-label-md text-on-surface">
                    Mobile Number <span className="text-error">*</span>
                  </label>
                  <input
                    id={`${uid}-phone`}
                    type="tel"
                    inputMode="numeric"
                    required
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="10-digit mobile number"
                    className="min-h-11 rounded-xl border border-outline bg-surface-container-lowest px-3.5 py-2.5 text-base md:text-sm font-mono tabular-nums text-on-surface focus-visible:outline-3 focus-visible:outline-focus-ring"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${uid}-email`} className="font-label text-label-md text-on-surface">
                    Email Address <span className="text-on-surface-variant">(Optional)</span>
                  </label>
                  <input
                    id={`${uid}-email`}
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    className="min-h-11 rounded-xl border border-outline bg-surface-container-lowest px-3.5 py-2.5 text-base md:text-sm text-on-surface focus-visible:outline-3 focus-visible:outline-focus-ring"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${uid}-subject`} className="font-label text-label-md text-on-surface">
                    Subject <span className="text-error">*</span>
                  </label>
                  <input
                    id={`${uid}-subject`}
                    type="text"
                    required
                    value={subject}
                    onChange={(e) => setSubject(e.target.value)}
                    placeholder="e.g., Consultation timings, directions"
                    className="min-h-11 rounded-xl border border-outline bg-surface-container-lowest px-3.5 py-2.5 text-base md:text-sm text-on-surface focus-visible:outline-3 focus-visible:outline-focus-ring"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor={`${uid}-message`} className="font-label text-label-md text-on-surface">
                  Message <span className="text-error">*</span>
                </label>
                <textarea
                  id={`${uid}-message`}
                  required
                  rows={4}
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                  placeholder="Share your question or preferred callback time..."
                  className="rounded-xl border border-outline bg-surface-container-lowest px-3.5 py-2.5 text-base md:text-sm text-on-surface focus-visible:outline-3 focus-visible:outline-focus-ring"
                />
              </div>

              <div className="flex flex-wrap items-center gap-gutter-sm pt-1">
                <button
                  type="submit"
                  disabled={submitting}
                  className="glass-sheen inline-flex items-center justify-center gap-2 min-h-11 px-gutter-lg py-2.5 rounded-full bg-primary text-on-primary hover:bg-primary-container hover:text-on-primary-container disabled:opacity-60 transition-colors duration-state-change font-label text-label-lg cursor-pointer"
                >
                  <Send className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>{submitting ? 'Sending inquiry…' : 'Send inquiry'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('booking', { scrollToForm: true })}
                  className="inline-flex items-center justify-center gap-2 min-h-11 px-gutter-lg py-2.5 rounded-full border border-outline bg-surface-container-lowest text-primary hover:border-primary hover:bg-surface-variant transition-colors duration-state-change font-label text-label-lg cursor-pointer"
                >
                  <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Book appointment</span>
                </button>
              </div>
            </form>
          </ScrollReveal>

          {/* Verified Clinic Contact Details (5 cols) */}
          <ScrollReveal
            as="aside"
            delayMs={80}
            className="lg:col-span-5 flex flex-col gap-gutter-md"
          >
            <div className="bg-surface-container-low border border-outline-variant rounded-2xl p-gutter-md md:p-gutter-lg flex flex-col gap-gutter-md glass-sheen glass-ambient-glow">
              <h2 className="font-headline text-title-lg text-on-surface">Clinic Details</h2>

              <div className="flex items-start gap-3">
                <MapPin className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <div className="flex flex-col gap-0.5">
                  <span className="font-title text-title-sm text-on-surface">Address</span>
                  <span className="font-body text-body-sm text-on-surface-variant">
                    {CLINIC_INFO.address}
                  </span>
                </div>
              </div>

              <div className="flex items-start gap-3">
                <Clock className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <div className="flex flex-col gap-0.5 font-mono text-body-sm text-on-surface-variant tabular-nums">
                  <span>Mon – Sat: {CLINIC_INFO.hoursWeekday}</span>
                  <span>Sun: {CLINIC_INFO.hoursSunday}</span>
                </div>
              </div>

              <div className="flex flex-col gap-2 pt-1 border-t border-outline-variant">
                <a
                  href={CLINIC_INFO.phoneHref}
                  className="inline-flex items-center gap-2 min-h-11 font-mono text-body-sm text-primary hover:underline tabular-nums w-fit"
                >
                  <Phone className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Primary: {CLINIC_INFO.phoneDisplay}</span>
                </a>
                <a
                  href={CLINIC_INFO.alternatePhoneHref}
                  className="inline-flex items-center gap-2 min-h-11 font-mono text-body-sm text-primary hover:underline tabular-nums w-fit"
                >
                  <Phone className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Alternate: {CLINIC_INFO.alternatePhoneDisplay}</span>
                </a>
                <a
                  href="mailto:krishnadentalclinic91@gmail.com"
                  className="inline-flex items-center gap-2 min-h-11 font-body text-body-sm text-primary hover:underline break-all w-fit"
                >
                  <Mail className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>krishnadentalclinic91@gmail.com</span>
                </a>
              </div>

              <div className="flex flex-wrap gap-2.5 pt-2 border-t border-outline-variant">
                <a
                  href={CLINIC_INFO.mapsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-2 min-h-11 px-4 py-2 rounded-full bg-primary text-on-primary hover:bg-primary-container hover:text-on-primary-container transition-colors font-label text-label-md"
                >
                  <Navigation className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span>Open Google Maps</span>
                </a>
                <a
                  href={CLINIC_INFO.whatsappHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-2 min-h-11 px-4 py-2 rounded-full border border-outline bg-surface-container-lowest text-primary hover:border-primary transition-colors font-label text-label-md"
                >
                  <span>WhatsApp Clinic</span>
                </a>
              </div>

              <div className="pt-2 border-t border-outline-variant flex flex-col gap-2">
                <span className="font-label text-label-md text-on-surface-variant">Follow us</span>
                <SocialLinks variant="light" />
              </div>
            </div>
          </ScrollReveal>
        </div>

        <ScrollReveal delayMs={100}>
          <Suspense
            fallback={
              <div
                aria-label="Loading directions map"
                className="w-full h-[320px] sm:h-[420px] rounded-lg border border-outline-variant bg-surface-container-low flex items-center justify-center font-body text-body-sm text-on-surface-variant"
              >
                Loading clinic map…
              </div>
            }
          >
            <ClinicDirectionsMap />
          </Suspense>
        </ScrollReveal>
      </div>
    </>
  );
}
