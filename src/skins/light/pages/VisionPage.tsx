import {
  Calendar,
  IndianRupee,
  MessageSquareText,
  Phone,
  ShieldCheck,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import { CLINIC_INFO, type PageRoute } from '../../../data/clinic';
import { PROFESSIONAL_INTERESTS, VISION_PAGE, VISION_PILLARS, type VisionPillar } from '../../../data/vision';
import { InteractiveMolarParticles } from '../../../components/InteractiveMolarParticles';
import { ScrollReveal } from '../../../components/MotionPrimitives';
import { SocialLinks } from '../components/SocialLinks';
import { VisionPhilosophySection } from '../components/VisionPhilosophySection';

interface VisionPageProps {
  onNavigate: (page: PageRoute, options?: { reason?: string; scrollToForm?: boolean }) => void;
}

const PILLAR_ICONS: Record<NonNullable<VisionPillar['icon']>, LucideIcon> = {
  explain: MessageSquareText,
  price: IndianRupee,
  modern: Sparkles,
  safety: ShieldCheck,
};

export function VisionPage({ onNavigate }: VisionPageProps) {
  return (
    <>
      {/* Teal Hero Banner */}
      <section className="bg-primary-container text-on-primary-container py-gutter-xl md:py-16">
        <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin grid grid-cols-1 lg:grid-cols-12 gap-gutter-xl items-center">
          {/* Left: Eyebrow, Editorial Serif H1, Lead & Actions */}
          <div className="lg:col-span-6 flex flex-col gap-gutter-lg vision-reveal">
            <div className="flex flex-col gap-gutter-md">
              <p className="font-label text-label-md text-secondary-container tracking-wider uppercase">
                {VISION_PAGE.eyebrow}
              </p>

              <h1 className="font-serif font-medium text-[2rem] sm:text-5xl lg:text-[3.5rem] leading-[1.1] tracking-tight text-balance text-on-primary-container">
                {VISION_PAGE.headline.before}
                <em className="italic text-secondary-container">{VISION_PAGE.headline.accent}</em>
                {VISION_PAGE.headline.after}
              </h1>

              <p className="font-body text-body-md sm:text-body-lg text-on-primary-container/95 leading-relaxed max-w-prose text-pretty">
                {VISION_PAGE.lead}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-gutter-sm sm:gap-gutter-md">
              <button
                type="button"
                onClick={() => onNavigate('booking', { scrollToForm: true })}
                className="glass-sheen inline-flex items-center justify-center gap-gutter-sm min-h-[44px] px-gutter-lg py-3 rounded-full bg-surface-container-lowest text-primary hover:bg-surface-variant hover:text-primary-container transition-colors duration-state-change focus-visible:outline-3 focus-visible:outline-focus-ring focus-visible:outline-offset-3 cursor-pointer whitespace-nowrap"
              >
                <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="font-label text-label-lg">Book online</span>
              </button>
              <a
                href={CLINIC_INFO.phoneHref}
                className="glass-sheen inline-flex items-center justify-center gap-gutter-sm min-h-[44px] px-gutter-lg py-3 rounded-full bg-surface-container-lowest text-primary hover:bg-surface-variant hover:text-primary-container transition-colors duration-state-change focus-visible:outline-3 focus-visible:outline-focus-ring focus-visible:outline-offset-3 whitespace-nowrap"
              >
                <Phone className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span className="font-label text-label-lg">Call to book</span>
              </a>
            </div>
          </div>

          {/* Right: Four Core Pillars 2x2 Grid */}
          <div className="lg:col-span-6">
            <h2 className="sr-only">Why patients choose us</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-gutter-md">
              {VISION_PILLARS.map((pillar, idx) => {
                const Icon = pillar.icon ? PILLAR_ICONS[pillar.icon] : ShieldCheck;
                return (
                  <ScrollReveal key={pillar.title} delayMs={idx * 70} distance={14}>
                    <div className="h-full vision-pillar-aura border border-on-primary/25 bg-primary/50 rounded-lg p-gutter-lg flex flex-col gap-gutter-sm">
                      <span className="inline-flex items-center justify-center w-10 h-10 rounded-md bg-on-primary/10 border border-on-primary/15 text-secondary-container shrink-0">
                        <Icon className="w-5 h-5" aria-hidden="true" />
                      </span>
                      <h3 className="font-title text-title-md text-on-primary-container">
                        {pillar.title}
                      </h3>
                      <p className="font-body text-body-sm text-on-primary-container/95 leading-relaxed">
                        {pillar.description}
                      </p>
                    </div>
                  </ScrollReveal>
                );
              })}
            </div>
          </div>
        </div>
      </section>

      {/* Interactive 3D Particle Molar Showcase */}
      <ScrollReveal distance={14} className="bg-surface py-gutter-xl md:py-12">
        <section
          aria-label="Interactive molar anatomy study"
          className="max-w-6xl mx-auto px-gutter-md md:px-page-margin"
        >
          <div className="rounded-[24px] surface-treatments rim-treatments text-hero-text p-gutter-md sm:p-gutter-lg md:p-10 grid grid-cols-1 lg:grid-cols-12 gap-gutter-lg lg:gap-10 items-center overflow-hidden">
            <div className="lg:col-span-7">
              <InteractiveMolarParticles className="w-full h-[310px] sm:h-[370px] lg:h-[420px] rounded-2xl border border-white/18 bg-[#03262A]/95 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)] cursor-crosshair" />
            </div>

            <div className="lg:col-span-5 flex flex-col gap-gutter-md">
              <p className="font-label text-label-md text-hero-accent tracking-wider uppercase">
                Biomimetic &amp; Endodontic Precision
              </p>
              <h2 className="font-serif font-medium text-[1.625rem] sm:text-[2rem] leading-[1.18] tracking-tight text-hero-text text-balance">
                Preserving natural tooth structure from{' '}
                <em className="italic text-hero-accent">crown to root</em>
              </h2>
              <p className="font-body text-body-md text-hero-body leading-relaxed text-pretty">
                Every treatment at {CLINIC_INFO.clinicName} starts with conserving as much healthy
                enamel, dentin, and root architecture as possible—combining gentle microesthetics
                with evidence-informed clinical planning.
              </p>
              <ul className="flex flex-wrap gap-2 pt-0.5">
                {PROFESSIONAL_INTERESTS.slice(0, 4).map((focusArea) => (
                  <li
                    key={focusArea}
                    className="inline-flex items-center px-3 py-1.5 rounded-full hero-surface-chip font-label text-label-md text-hero-body"
                  >
                    {focusArea}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </section>
      </ScrollReveal>

      {/* Editorial Body Sections */}
      <VisionPhilosophySection />

      {/* Full-Width Closing Commitment Band */}
      <ScrollReveal
        as="section"
        distance={14}
        aria-label="Book your visit"
        className="bg-primary-container text-on-primary-container border-t border-primary/30 py-gutter-xl md:py-16"
      >
        <div className="max-w-3xl mx-auto px-gutter-md md:px-page-margin text-center flex flex-col items-center gap-gutter-md">
          <p className="font-body text-body-lg sm:text-[1.25rem] leading-relaxed text-on-primary-container max-w-prose text-balance">
            {VISION_PAGE.closing.statement}
          </p>
          <p className="font-serif font-medium italic text-[1.375rem] sm:text-[1.75rem] leading-snug text-secondary-container text-balance">
            {VISION_PAGE.closing.signature}
          </p>
          <div className="pt-gutter-sm flex flex-wrap items-center justify-center gap-gutter-sm sm:gap-gutter-md">
            <button
              type="button"
              onClick={() => onNavigate('booking', { scrollToForm: true })}
              className="glass-sheen inline-flex items-center justify-center gap-gutter-sm min-h-[44px] px-gutter-lg py-3 rounded-full bg-surface-container-lowest text-primary hover:bg-surface-variant hover:text-primary-container transition-colors duration-state-change focus-visible:outline-3 focus-visible:outline-focus-ring focus-visible:outline-offset-3 cursor-pointer whitespace-nowrap"
            >
              <Calendar className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="font-label text-label-lg">Book online</span>
            </button>
            <a
              href={CLINIC_INFO.phoneHref}
              className="glass-sheen inline-flex items-center justify-center gap-gutter-sm min-h-[44px] px-gutter-lg py-3 rounded-full bg-surface-container-lowest text-primary hover:bg-surface-variant hover:text-primary-container transition-colors duration-state-change focus-visible:outline-3 focus-visible:outline-focus-ring focus-visible:outline-offset-3 whitespace-nowrap"
            >
              <Phone className="w-4 h-4 shrink-0" aria-hidden="true" />
              <span className="font-label text-label-lg">Call to book</span>
            </a>
          </div>
          <SocialLinks variant="dark" className="justify-center pt-gutter-xs" />
        </div>
      </ScrollReveal>
    </>
  );
}
