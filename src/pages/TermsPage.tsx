import { CLINIC_INFO, type PageRoute } from '../data/clinic';
import { TERMS_SECTIONS } from '../data/clinicPages';
import { ScrollReveal } from '../components/MotionPrimitives';
import { DoctorEmblem } from '../components/DoctorEmblem';

interface TermsPageProps {
  onNavigate: (page: PageRoute, options?: { reason?: string; scrollToForm?: boolean }) => void;
}

export function TermsPage({ onNavigate }: TermsPageProps) {
  return (
    <>
      <section className="bg-primary-container text-on-primary-container py-gutter-lg md:py-gutter-xl">
        <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin flex flex-col gap-gutter-md">
          <span className="inline-flex items-center gap-1.5 font-label text-label-md text-on-primary-container tracking-wider uppercase">
            <DoctorEmblem variant="dark" className="w-6 h-6 shrink-0" />
            <span>{CLINIC_INFO.clinicName} · Care &amp; Website Guidelines</span>
          </span>
          <h1 className="font-display text-display-lg-mobile md:text-display-lg text-on-primary-container text-balance max-w-3xl">
            Terms of Use &amp; Clinical Notice
          </h1>
          <p className="font-body text-body-md text-on-primary-container/95 max-w-2xl text-pretty">
            Guidelines for using the {CLINIC_INFO.clinicName} online appointment scheduler, patient
            education pages, and clinic contact tools.
          </p>
        </div>
      </section>

      <div className="max-w-4xl mx-auto px-gutter-md md:px-page-margin py-gutter-xl md:py-section flex flex-col gap-gutter-lg">
        {TERMS_SECTIONS.map((section, idx) => (
          <ScrollReveal
            as="section"
            key={section.id}
            delayMs={Math.min(idx * 40, 160)}
            className="glass-surface rounded-2xl border border-outline-variant p-gutter-md md:p-gutter-lg flex flex-col gap-3"
          >
            <h2 className="font-headline text-title-lg text-on-surface">{section.title}</h2>
            {section.paragraphs.map((p) => (
              <p key={p} className="font-body text-body-md text-on-surface-variant leading-relaxed">
                {p}
              </p>
            ))}
            {section.bullets && (
              <ul className="list-disc pl-5 flex flex-col gap-1.5 font-body text-body-md text-on-surface-variant">
                {section.bullets.map((bullet) => (
                  <li key={bullet}>{bullet}</li>
                ))}
              </ul>
            )}
          </ScrollReveal>
        ))}

        <div className="bg-surface-container-low border border-outline-variant rounded-2xl p-gutter-md md:p-gutter-lg flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex flex-col gap-1">
            <span className="font-title text-title-md text-on-surface">
              Ready to schedule an in-person consultation?
            </span>
            <span className="font-body text-body-sm text-on-surface-variant">
              {CLINIC_INFO.doctorFull} · {CLINIC_INFO.locationShort}
            </span>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={() => onNavigate('booking', { scrollToForm: true })}
              className="min-h-11 px-5 py-2.5 rounded-full bg-primary text-on-primary hover:bg-primary-container hover:text-on-primary-container font-label text-label-md cursor-pointer"
            >
              Book appointment
            </button>
            <button
              type="button"
              onClick={() => onNavigate('privacy')}
              className="min-h-11 px-5 py-2.5 rounded-full border border-outline bg-surface-container-lowest text-primary hover:border-primary font-label text-label-md cursor-pointer"
            >
              Privacy policy
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
