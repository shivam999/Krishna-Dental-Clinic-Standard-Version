import { useState } from 'react';
import { Calendar, ChevronDown, Phone } from 'lucide-react';
import { CLINIC_INFO, type PageRoute } from '../data/clinic';
import { FAQ_ITEMS, type FaqItem } from '../data/clinicPages';
import { ScrollReveal } from '../components/MotionPrimitives';
import { DoctorEmblem } from '../components/DoctorEmblem';

interface FaqPageProps {
  onNavigate: (page: PageRoute, options?: { reason?: string; scrollToForm?: boolean }) => void;
}

const FAQ_CATEGORIES: { id: 'all' | FaqItem['category']; label: string }[] = [
  { id: 'all', label: 'All Questions' },
  { id: 'appointments', label: 'Appointments & Booking' },
  { id: 'care', label: 'Clinical Care & Safety' },
  { id: 'privacy', label: 'Privacy & Records' },
];

export function FaqPage({ onNavigate }: FaqPageProps) {
  const [category, setCategory] = useState<'all' | FaqItem['category']>('all');
  const [openIds, setOpenIds] = useState<string[]>([FAQ_ITEMS[0]?.id ?? '']);

  const visibleItems =
    category === 'all' ? FAQ_ITEMS : FAQ_ITEMS.filter((item) => item.category === category);

  const toggleItem = (id: string) => {
    setOpenIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  return (
    <>
      <section className="bg-primary-container text-on-primary-container py-gutter-lg md:py-gutter-xl">
        <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin flex flex-col gap-gutter-md">
          <span className="inline-flex items-center gap-1.5 font-label text-label-md text-on-primary-container tracking-wider uppercase">
            <DoctorEmblem variant="dark" className="w-6 h-6 shrink-0" />
            <span>{CLINIC_INFO.clinicName} · Patient Guide</span>
          </span>
          <h1 className="font-display text-display-lg-mobile md:text-display-lg text-on-primary-container text-balance max-w-3xl">
            Frequently Asked Questions
          </h1>
          <p className="font-body text-body-md text-on-primary-container/95 max-w-2xl text-pretty">
            Clear answers on scheduling a 30-minute visit, arriving at the clinic, sterilization
            protocols, and cancelling or rescheduling an appointment.
          </p>
        </div>
      </section>

      <div className="max-w-4xl mx-auto px-gutter-md md:px-page-margin py-gutter-xl md:py-section flex flex-col gap-gutter-lg">
        <div role="tablist" aria-label="FAQ categories" className="flex flex-wrap gap-2">
          {FAQ_CATEGORIES.map((tab) => {
            const active = category === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCategory(tab.id)}
                className={`min-h-11 px-4 py-2 rounded-full border font-label text-label-md transition-colors cursor-pointer ${
                  active
                    ? 'bg-primary text-on-primary border-primary'
                    : 'bg-surface-container-low text-on-surface border-outline-variant hover:border-primary'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-col gap-3">
          {visibleItems.map((item, idx) => {
            const isOpen = openIds.includes(item.id);
            const panelId = `${item.id}-panel`;
            return (
              <ScrollReveal key={item.id} delayMs={Math.min(idx * 40, 160)}>
                <div className="glass-surface glass-ambient-glow rounded-xl border border-outline-variant overflow-hidden">
                  <h2 className="m-0">
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={panelId}
                      onClick={() => toggleItem(item.id)}
                      className="w-full min-h-11 px-5 py-4 flex items-center justify-between gap-4 text-left font-title text-title-md text-on-surface hover:bg-surface-container-low/60 transition-colors cursor-pointer"
                    >
                      <span>{item.question}</span>
                      <ChevronDown
                        className={`w-5 h-5 text-primary shrink-0 transition-transform duration-200 ${
                          isOpen ? 'rotate-180' : ''
                        }`}
                        aria-hidden="true"
                      />
                    </button>
                  </h2>
                  {isOpen && (
                    <div
                      id={panelId}
                      className="px-5 pb-4 pt-1 font-body text-body-md text-on-surface-variant leading-relaxed border-t border-outline-variant/60"
                    >
                      {item.answer}
                    </div>
                  )}
                </div>
              </ScrollReveal>
            );
          })}
        </div>

        <ScrollReveal className="bg-surface-container-low border border-outline-variant rounded-2xl p-gutter-md md:p-gutter-lg flex flex-col sm:flex-row sm:items-center justify-between gap-gutter-md">
          <div className="flex flex-col gap-1">
            <h2 className="font-title text-title-md text-on-surface">Still have a question?</h2>
            <p className="font-body text-body-sm text-on-surface-variant">
              Book a consultation online or reach {CLINIC_INFO.clinicName} directly.
            </p>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={() => onNavigate('booking', { scrollToForm: true })}
              className="inline-flex items-center justify-center gap-2 min-h-11 px-5 py-2.5 rounded-full bg-primary text-on-primary hover:bg-primary-container hover:text-on-primary-container font-label text-label-md cursor-pointer"
            >
              <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Book online</span>
            </button>
            <button
              type="button"
              onClick={() => onNavigate('contact')}
              className="inline-flex items-center justify-center gap-2 min-h-11 px-5 py-2.5 rounded-full border border-outline bg-surface-container-lowest text-primary hover:border-primary font-label text-label-md cursor-pointer"
            >
              <Phone className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span>Contact clinic</span>
            </button>
          </div>
        </ScrollReveal>
      </div>
    </>
  );
}
