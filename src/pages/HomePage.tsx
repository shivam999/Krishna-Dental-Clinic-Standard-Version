import { lazy, Suspense, useEffect, useState } from 'react';
import { ArrowRight, MapPin, Navigation, Phone } from 'lucide-react';
import {
  CLINIC_IMAGES,
  CLINIC_INFO,
  HOMEPAGE_TREATMENTS,
  type BookingRequest,
  type PageRoute,
} from '../data/clinic';
import { ClinicImage } from '../components/ClinicImage';
import { DoctorEmblem } from '../components/DoctorEmblem';
import { HomeVisionPreview } from '../components/HomeVisionPreview';
import { ParallaxVisual, ScrollReveal } from '../components/MotionPrimitives';
import { SocialLinks } from '../components/SocialLinks';
import { usePrefersReducedMotion } from '../hooks/usePrefersReducedMotion';
import type { CreateServerBookingResponse } from '../utils/bookingsApi';

const ClinicDirectionsMap = lazy(() =>
  import('../components/ClinicDirectionsMap').then((m) => ({ default: m.ClinicDirectionsMap })),
);
const QuickBookingModal = lazy(() =>
  import('../components/QuickBookingModal').then((m) => ({ default: m.QuickBookingModal })),
);

interface HomePageProps {
  onNavigate?: (
    page: PageRoute,
    options?: { reason?: string; scrollToForm?: boolean },
  ) => void;
  savedBookings: BookingRequest[];
  onSubmitBooking: (
    booking: Omit<BookingRequest, 'id' | 'createdAt'>,
  ) => Promise<CreateServerBookingResponse>;
}

const DOCTOR_SILHOUETTE_PATH =
  'M 176.2 1197.0 C 177.2 1190.7, 180.8 1171.7, 182.3 1159.0 C 183.8 1146.3, 184.1 1133.4, 185.2 1120.6 C 186.3 1107.8, 187.5 1095.0, 189.1 1082.3 C 190.7 1069.6, 192.9 1056.9, 194.9 1044.2 C 196.9 1031.5, 199.1 1018.8, 201.3 1006.1 C 203.5 993.4, 206.2 980.9, 208.2 968.2 C 210.2 955.5, 211.9 942.8, 213.5 930.0 C 215.1 917.2, 216.2 904.4, 218.0 891.7 C 219.8 879.0, 222.2 866.4, 224.6 853.8 C 227.0 841.2, 229.8 828.6, 232.3 816.0 C 234.8 803.4, 244.2 787.2, 239.7 778.4 C 235.2 769.6, 214.2 771.1, 205.2 763.1 C 196.2 755.1, 190.8 742.1, 185.9 730.5 C 181.0 718.9, 178.8 705.7, 176.0 693.2 C 173.2 680.7, 171.2 668.0, 169.3 655.3 C 167.4 642.6, 165.1 629.9, 164.4 617.1 C 163.7 604.3, 163.9 591.3, 165.0 578.5 C 166.1 565.7, 168.5 553.1, 170.9 540.5 C 173.3 527.9, 176.2 515.5, 179.2 503.0 C 182.1 490.6, 184.7 478.0, 188.6 465.8 C 192.5 453.6, 196.8 441.3, 202.7 430.0 C 208.6 418.7, 215.2 406.9, 223.9 397.8 C 232.7 388.7, 243.9 380.8, 255.2 375.4 C 266.5 370.0, 279.7 369.1, 291.9 365.4 C 304.1 361.7, 316.2 357.2, 328.4 353.2 C 340.6 349.2, 354.2 347.4, 365.0 341.2 C 375.8 335.0, 388.6 326.4, 393.1 316.1 C 397.6 305.8, 394.8 291.3, 391.9 279.4 C 388.9 267.5, 379.6 256.7, 375.4 244.7 C 371.1 232.7, 368.6 219.8, 366.4 207.2 C 364.2 194.6, 363.0 181.7, 362.4 169.1 C 361.8 156.5, 361.4 143.9, 362.8 131.5 C 364.2 119.0, 365.6 105.7, 370.8 94.4 C 376.0 83.1, 384.2 71.2, 393.9 63.6 C 403.6 56.0, 417.0 53.0, 429.1 48.9 C 441.2 44.8, 454.2 39.4, 466.4 39.1 C 478.6 38.8, 490.7 43.3, 502.5 46.9 C 514.3 50.5, 527.5 53.4, 537.0 60.8 C 546.5 68.1, 553.8 80.0, 559.7 91.0 C 565.7 102.0, 571.2 114.6, 572.7 126.9 C 574.2 139.2, 570.0 152.2, 569.0 164.8 C 568.0 177.4, 568.8 190.2, 566.8 202.7 C 564.8 215.2, 561.5 228.1, 556.8 239.9 C 552.1 251.7, 541.7 262.0, 538.4 273.6 C 535.1 285.2, 533.4 298.6, 536.9 309.8 C 540.4 321.0, 550.0 333.1, 559.6 340.8 C 569.2 348.5, 582.8 351.4, 594.6 356.2 C 606.4 361.0, 618.3 366.1, 630.5 369.8 C 642.7 373.5, 656.4 373.4, 667.9 378.5 C 679.4 383.6, 690.8 391.3, 699.7 400.2 C 708.6 409.1, 715.1 420.6, 721.4 431.7 C 727.7 442.8, 733.5 454.7, 737.5 466.7 C 741.5 478.7, 743.1 491.4, 745.2 503.9 C 747.3 516.4, 747.4 529.2, 750.1 541.7 C 752.8 554.2, 760.0 566.1, 761.2 578.6 C 762.5 591.1, 759.2 604.2, 757.6 616.9 C 756.0 629.6, 754.7 642.4, 751.9 654.9 C 749.1 667.4, 745.2 679.8, 740.9 691.9 C 736.6 704.0, 733.3 717.1, 726.3 727.4 C 719.3 737.7, 706.6 745.5, 698.8 753.6 C 691.0 761.7, 681.7 765.9, 679.7 775.9 C 677.7 785.9, 684.5 801.2, 686.7 813.9 C 688.9 826.6, 690.9 839.2, 692.9 851.9 C 694.9 864.6, 697.1 877.4, 698.6 890.1 C 700.1 902.9, 701.0 915.6, 701.9 928.4 C 702.8 941.2, 703.1 954.0, 704.1 966.8 C 705.1 979.6, 706.5 992.4, 707.9 1005.2 C 709.3 1018.0, 710.9 1030.7, 712.3 1043.4 C 713.7 1056.2, 715.0 1068.9, 716.3 1081.7 C 717.5 1094.5, 719.1 1107.3, 719.8 1120.1 C 720.4 1132.9, 719.7 1145.8, 720.2 1158.6 C 720.7 1171.4, 722.4 1190.6, 722.8 1197.0';

function isMobilePhoneDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;

  const ua = navigator.userAgent || '';
  const isExplicitTablet =
    /iPad|Tablet|PlayBook|Silk|Kindle|Nexus 7|Nexus 9|Nexus 10|SM-T|GT-P|KFAPWI/i.test(ua) ||
    (/Android/i.test(ua) && !/Mobile/i.test(ua)) ||
    (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1);

  if (isExplicitTablet) return false;

  const minScreenDim = Math.min(
    window.screen.width || window.innerWidth,
    window.screen.height || window.innerHeight,
  );

  const uaData = (navigator as Navigator & { userAgentData?: { mobile?: boolean } }).userAgentData;
  if (typeof uaData?.mobile === 'boolean') {
    return uaData.mobile && minScreenDim < 600;
  }

  const isPhoneUa =
    /iPhone|iPod|Windows Phone|IEMobile|Opera Mini|BlackBerry|BB10/i.test(ua) ||
    (/Android/i.test(ua) && /Mobile/i.test(ua));

  return isPhoneUa && minScreenDim < 600;
}

export function HomePage({ onNavigate, savedBookings, onSubmitBooking }: HomePageProps) {
  const [quickBookOpen, setQuickBookOpen] = useState(false);
  const [isMobilePhone, setIsMobilePhone] = useState(() => isMobilePhoneDevice());
  const reduceMotion = usePrefersReducedMotion();

  useEffect(() => {
    const updateDeviceType = () => setIsMobilePhone(isMobilePhoneDevice());
    window.addEventListener('resize', updateDeviceType);
    window.addEventListener('orientationchange', updateDeviceType);
    return () => {
      window.removeEventListener('resize', updateDeviceType);
      window.removeEventListener('orientationchange', updateDeviceType);
    };
  }, []);

  return (
    <>
      {/* Hero Banner with 3-Column Composition & Full-Height Doctor Portrait */}
      <div className="px-2 sm:px-4 md:px-6 pt-3 md:pt-4 bg-surface">
        <section className="max-w-7xl mx-auto rounded-[24px] md:rounded-[32px] surface-hero rim-hero text-hero-text relative overflow-hidden pt-gutter-md lg:py-0">
          <div className="px-gutter-md sm:px-gutter-lg md:px-page-margin grid grid-cols-1 lg:grid-cols-12 gap-gutter-md lg:gap-gutter-lg items-center lg:min-h-[395px] xl:min-h-[410px]">
            {/* Left: Location Badge, Editorial Headline, Attribution, CTAs, Hours & Socials */}
            <div className="order-1 lg:col-span-4 flex flex-col gap-3 lg:py-4 z-10">
              <div className="inline-flex items-center gap-2 self-start px-3.5 py-1 rounded-full hero-badge font-label text-label-sm uppercase tracking-[0.12em]">
                <span className="w-1.5 h-1.5 rounded-full bg-hero-accent shrink-0" aria-hidden="true" />
                <span>{CLINIC_INFO.locationShort}</span>
              </div>

              <h1 className="font-display text-[30px] leading-[1.12] sm:text-[34px] lg:text-[31px] xl:text-[36px] tracking-[-0.025em] font-light text-hero-text text-balance">
                Modern dental care and clear guidance — built around your smile.
              </h1>

              <div className="flex items-center gap-2.5">
                <DoctorEmblem variant="dark" className="w-7 h-7 shrink-0" />
                <p className="font-body text-body-sm sm:text-body-md text-hero-body">
                  Led by{' '}
                  <strong className="font-semibold text-hero-text">{CLINIC_INFO.doctorFull}</strong>
                </p>
              </div>

              <div className="grid grid-cols-1 min-[360px]:grid-cols-2 sm:flex sm:flex-wrap items-center gap-gutter-sm sm:gap-2.5 pt-0.5">
                <button
                  type="button"
                  onClick={() => setQuickBookOpen(true)}
                  className="glass-sheen inline-flex items-center justify-center gap-gutter-xs sm:gap-gutter-sm min-h-11 px-5 py-2.5 rounded-full hero-cta-primary transition-colors duration-state-change cursor-pointer whitespace-nowrap"
                >
                  <span className="font-label text-label-lg font-semibold">Book online</span>
                </button>
                <a
                  href={isMobilePhone ? CLINIC_INFO.phoneHref : CLINIC_INFO.whatsappHref}
                  target={isMobilePhone ? undefined : '_blank'}
                  rel={isMobilePhone ? undefined : 'noopener noreferrer'}
                  className="glass-sheen inline-flex items-center justify-center gap-gutter-xs sm:gap-gutter-sm min-h-11 px-5 py-2.5 rounded-full hero-cta-secondary transition-colors duration-state-change whitespace-nowrap"
                >
                  <Phone className="w-4 h-4 text-hero-accent shrink-0" aria-hidden="true" />
                  <span className="font-label text-label-lg">Call to book</span>
                </a>
              </div>

              <p className="font-mono text-label-md text-hero-body/90 leading-relaxed tabular-nums">
                <span className="block sm:inline">
                  Open Mon–Sat: {CLINIC_INFO.hoursWeekday}
                </span>
                <span className="hidden sm:inline mx-1.5 opacity-60" aria-hidden="true">
                  ·
                </span>
                <span className="block sm:inline">Sun: {CLINIC_INFO.hoursSunday}</span>
              </p>

              <SocialLinks variant="dark" />
            </div>

            {/* Center: Full-Height Seamless Hero Portrait with Moving Rim Light Tracing Coat to Head */}
            <div className="order-3 lg:order-2 lg:col-span-4 self-end flex justify-center items-end relative">
              <ParallaxVisual
                speed={0.025}
                maxOffset={6}
                className="relative w-full max-w-[320px] sm:max-w-[355px] lg:max-w-none lg:w-[350px] xl:w-[368px] mx-auto -mb-1.5 flex items-end justify-center [-webkit-mask-image:linear-gradient(to_right,transparent_0%,black_16%,black_84%,transparent_100%)] [mask-image:linear-gradient(to_right,transparent_0%,black_16%,black_84%,transparent_100%)]"
              >
                <ClinicImage
                  src={CLINIC_IMAGES.doctorHeroTeal}
                  alt={`${CLINIC_INFO.doctorFull} at ${CLINIC_INFO.clinicName}`}
                  width={747}
                  height={1000}
                  loading="eager"
                  fetchPriority="high"
                  fallbackLabel={CLINIC_INFO.doctorFull}
                  className="w-full h-[360px] sm:h-[395px] lg:h-[400px] xl:h-[416px] object-cover object-top block [-webkit-mask-image:linear-gradient(to_bottom,transparent_0%,black_14%,black_100%)] [mask-image:linear-gradient(to_bottom,transparent_0%,black_14%,black_100%)]"
                />
                <svg
                  aria-hidden="true"
                  viewBox="0 0 896 1200"
                  preserveAspectRatio="xMidYMin slice"
                  className="pointer-events-none absolute inset-0 w-full h-full"
                >
                  <defs>
                    <filter
                      id="doctor-aura-feather"
                      filterUnits="userSpaceOnUse"
                      x="0"
                      y="0"
                      width="896"
                      height="1200"
                    >
                      <feGaussianBlur stdDeviation="5.5" />
                    </filter>
                    <filter
                      id="doctor-aura-crisp"
                      filterUnits="userSpaceOnUse"
                      x="0"
                      y="0"
                      width="896"
                      height="1200"
                    >
                      <feGaussianBlur stdDeviation="1.5" />
                    </filter>
                    <filter
                      id="doctor-aura-inner-feather"
                      filterUnits="userSpaceOnUse"
                      x="0"
                      y="0"
                      width="896"
                      height="1200"
                    >
                      <feGaussianBlur stdDeviation="1" />
                    </filter>
                    <mask
                      id="doctor-body-aura-mask"
                      maskUnits="userSpaceOnUse"
                      x="0"
                      y="0"
                      width="896"
                      height="1200"
                    >
                      <rect width="896" height="1200" fill="#000000" />
                      <path
                        d={DOCTOR_SILHOUETTE_PATH}
                        fill="none"
                        stroke="#FFFFFF"
                        strokeWidth="22"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        filter="url(#doctor-aura-feather)"
                      />
                      <path
                        d={DOCTOR_SILHOUETTE_PATH}
                        fill="none"
                        stroke="#FFFFFF"
                        strokeWidth="8.5"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        filter="url(#doctor-aura-crisp)"
                      />
                      <path
                        d={`${DOCTOR_SILHOUETTE_PATH} L 722.8 1220 L 176.2 1220 Z`}
                        fill="#000000"
                        filter="url(#doctor-aura-inner-feather)"
                      />
                    </mask>

                    <radialGradient id="doctor-aura-warm-lobe" cx="50%" cy="50%" r="50%">
                      <stop offset="0%" stopColor="#FFFFFF" stopOpacity="1" />
                      <stop offset="35%" stopColor="#D9F6F7" stopOpacity="0.92" />
                      <stop offset="68%" stopColor="#77D1D4" stopOpacity="0.45" />
                      <stop offset="100%" stopColor="#77D1D4" stopOpacity="0" />
                    </radialGradient>
                    <radialGradient id="doctor-aura-cool-lobe" cx="50%" cy="50%" r="50%">
                      <stop offset="0%" stopColor="#E0FFFD" stopOpacity="0.78" />
                      <stop offset="45%" stopColor="#77D1D4" stopOpacity="0.42" />
                      <stop offset="100%" stopColor="#295E60" stopOpacity="0" />
                    </radialGradient>
                  </defs>

                  <g mask="url(#doctor-body-aura-mask)" className="doctor-aura-flow">
                    <rect width="896" height="1200" fill="#77D1D4" opacity="0.16" />

                    <g>
                      {!reduceMotion && (
                        <animateTransform
                          attributeName="transform"
                          type="rotate"
                          from="0 455 520"
                          to="360 455 520"
                          dur="5.2s"
                          repeatCount="indefinite"
                        />
                      )}
                      <ellipse
                        cx="455"
                        cy="125"
                        rx="280"
                        ry="250"
                        fill="url(#doctor-aura-warm-lobe)"
                      />
                      <ellipse
                        cx="455"
                        cy="915"
                        rx="250"
                        ry="220"
                        fill="url(#doctor-aura-cool-lobe)"
                      />
                    </g>
                  </g>
                </svg>
              </ParallaxVisual>
            </div>

            {/* Right: Meet Your Dentist Profile Card */}
            <ScrollReveal
              as="aside"
              delayMs={40}
              distance={10}
              aria-label="Meet your dentist"
              className="order-2 lg:order-3 lg:col-span-4 lg:my-3 z-10 rounded-2xl hero-surface-card glass-sheen glass-ambient-glow p-3.5 sm:p-4 flex flex-col gap-2 sm:gap-2.5"
            >
              <p className="font-label text-label-sm uppercase tracking-[0.14em] text-hero-accent">
                Meet Your Dentist
              </p>

              <div className="flex items-start gap-2.5">
                <DoctorEmblem variant="dark" className="w-9 h-9 shrink-0 mt-0.5" />
                <div className="flex flex-col gap-0.5 min-w-0">
                  <h2 className="font-display text-title-md sm:text-[19px] font-semibold text-hero-text leading-snug">
                    {CLINIC_INFO.doctorFull}
                  </h2>
                  <p className="font-body text-xs sm:text-body-sm font-medium text-hero-accent leading-snug">
                    Lead General Dentist and Bio Clear Specialist — {CLINIC_INFO.clinicName}
                  </p>
                </div>
              </div>

              <p className="font-body text-body-sm leading-snug text-hero-body">
                Over a decade of experience in treating dental conditions and performing dental
                procedures, caring for approximately 22,000 patients (OP&apos;s) to date.
              </p>

              <div className="border-t border-white/15 pt-2.5">
                <p className="font-body text-xs sm:text-body-sm text-hero-text leading-snug">
                  <span className="font-semibold text-hero-accent">Education:</span>{' '}
                  {CLINIC_INFO.dentalEducation}
                </p>
              </div>

              <dl className="grid grid-cols-2 gap-2.5 pt-0.5">
                <div className="relative rounded-xl hero-surface-chip glass-sheen p-2.5 sm:p-3 flex flex-col-reverse gap-0.5 transition-[transform,background-color,border-color,box-shadow] duration-200 ease-out hover:-translate-y-1.5 hover:scale-[1.04] hover:shadow-xl hover:z-10 active:scale-[0.97] motion-reduce:transition-none motion-reduce:hover:transform-none motion-reduce:active:transform-none">
                  <dt className="font-body text-[11px] sm:text-xs text-hero-body/90 leading-snug">
                    Years of experience
                  </dt>
                  <dd className="font-display text-[22px] sm:text-[24px] font-light text-hero-accent leading-none tabular-nums">
                    10+
                  </dd>
                </div>
                <div className="relative rounded-xl hero-surface-chip glass-sheen p-2.5 sm:p-3 flex flex-col-reverse gap-0.5 transition-[transform,background-color,border-color,box-shadow] duration-200 ease-out hover:-translate-y-1.5 hover:scale-[1.04] hover:shadow-xl hover:z-10 active:scale-[0.97] motion-reduce:transition-none motion-reduce:hover:transform-none motion-reduce:active:transform-none">
                  <dt className="font-body text-[11px] sm:text-xs text-hero-body/90 leading-snug">
                    Patients (OP&apos;s) cared for &amp; counting
                  </dt>
                  <dd className="font-display text-[22px] sm:text-[24px] font-light text-hero-accent leading-none tabular-nums">
                    22,000
                  </dd>
                </div>
              </dl>
            </ScrollReveal>
          </div>
        </section>
      </div>

      {/* Concise Vision & Core Pillars Preview */}
      <HomeVisionPreview onReadFullVision={() => onNavigate?.('vision')} />

      {/* Treatment Highlights */}
      <section
        aria-labelledby="home-treatments-heading-dark"
        className="bg-surface border-t border-outline-variant/80 py-gutter-xl md:py-section"
      >
        <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin flex flex-col gap-gutter-lg">
          <div className="flex flex-col md:flex-row md:items-end justify-between gap-gutter-md">
            <div className="flex flex-col gap-gutter-xs max-w-2xl">
              <p className="font-label text-label-md text-primary tracking-wide uppercase">
                Treatments &amp; Services
              </p>
              <h2
                id="home-treatments-heading-dark"
                className="font-headline text-headline-lg-mobile md:text-headline-lg text-on-surface text-balance"
              >
                Focused dental care tailored to your visit
              </h2>
            </div>
            <button
              type="button"
              onClick={() => onNavigate?.('treatments')}
              className="glass-sheen inline-flex items-center justify-center gap-2 min-h-11 px-5 py-2.5 rounded-full border border-outline bg-surface-container-lowest text-primary hover:border-primary hover:bg-surface-variant font-label text-label-md cursor-pointer self-start md:self-auto whitespace-nowrap"
            >
              <span>View all treatments</span>
              <ArrowRight className="w-4 h-4 shrink-0" aria-hidden="true" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-gutter-md">
            {HOMEPAGE_TREATMENTS.map((item, idx) => (
              <ScrollReveal
                as="article"
                key={item.id}
                delayMs={Math.min(idx * 50, 200)}
                className="glass-surface glass-sheen glass-ambient-glow rounded-xl p-gutter-md md:p-gutter-lg flex flex-col justify-between gap-gutter-md lux-card-hover"
              >
                <div className="flex flex-col gap-1.5">
                  <span className="font-label text-label-sm text-primary uppercase tracking-wider">
                    {item.subtitle}
                  </span>
                  <h3 className="font-title text-title-lg text-on-surface">{item.title}</h3>
                  <p className="font-body text-body-sm text-on-surface-variant leading-relaxed">
                    {item.description}
                  </p>
                </div>
                <div className="pt-3 border-t border-outline-variant flex items-center justify-between gap-3">
                  <span className="font-mono text-label-md text-on-surface-variant tabular-nums">
                    {item.durationOrVisits}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      onNavigate?.('booking', {
                        reason: item.bookingReason,
                        scrollToForm: true,
                      })
                    }
                    className="min-h-11 px-4 py-2 rounded-full bg-primary text-on-primary hover:bg-primary-container hover:text-on-primary-container font-label text-label-md cursor-pointer whitespace-nowrap"
                  >
                    {item.actionLabel}
                  </button>
                </div>
              </ScrollReveal>
            ))}
          </div>
        </div>
      </section>

      {/* Clinic Hours & Directions in Chilakaluripet */}
      <section
        id="clinic-directions"
        className="bg-surface-container-low border-t border-border-panel py-gutter-xl md:py-section"
      >
        <div className="max-w-6xl mx-auto px-gutter-md md:px-page-margin flex flex-col gap-gutter-xl">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-gutter-lg lg:gap-gutter-xl items-center">
            <ScrollReveal delayMs={30} className="lg:col-span-5 flex flex-col gap-gutter-lg">
              <div className="flex flex-col gap-gutter-xs">
                <h2 className="font-headline text-headline-lg-mobile md:text-headline-lg font-light text-on-surface text-balance">
                  Visit us in Chilakaluripet
                </h2>
                <p className="font-body text-body-md text-on-surface-variant text-pretty">
                  Located opposite Sri Venkateswara Arya Vysya Kalyana Mandapam in Chilakaluripet,
                  with ground-floor access and convenient parking.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-gutter-sm sm:gap-3">
                <a
                  href={CLINIC_INFO.mapsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="glass-sheen inline-flex items-center justify-center gap-gutter-sm min-h-11 px-6 py-3 rounded-full bg-primary text-on-primary hover:bg-primary-hover transition-colors duration-state-change whitespace-nowrap"
                >
                  <Navigation className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <span className="font-label text-label-lg font-semibold">Open Google Maps</span>
                </a>
                <a
                  href={CLINIC_INFO.phoneHref}
                  className="glass-ambient-glow inline-flex items-center justify-center gap-gutter-xs min-h-11 px-5 py-3 rounded-full border border-outline bg-surface-container-lowest font-mono text-mono-md text-on-surface hover:border-primary/50 hover:text-primary tabular-nums transition-colors duration-state-change whitespace-nowrap"
                >
                  <Phone className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <span>{CLINIC_INFO.phoneDisplay}</span>
                </a>
                <a
                  href={CLINIC_INFO.alternatePhoneHref}
                  aria-label={`Alternate phone ${CLINIC_INFO.alternatePhoneDisplay}`}
                  className="glass-ambient-glow inline-flex items-center justify-center gap-gutter-xs min-h-11 px-5 py-3 rounded-full border border-outline bg-surface-container-lowest font-mono text-mono-md text-on-surface hover:border-primary/50 hover:text-primary tabular-nums transition-colors duration-state-change whitespace-nowrap"
                >
                  <Phone className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                  <span>Alt: {CLINIC_INFO.alternatePhoneDisplay}</span>
                </a>
              </div>
            </ScrollReveal>

            <ScrollReveal
              delayMs={100}
              className="lg:col-span-7 glass-surface glass-sheen glass-ambient-glow rounded-2xl p-gutter-md md:p-gutter-lg flex flex-col gap-gutter-md"
            >
              <div className="flex items-start justify-between gap-gutter-sm md:gap-gutter-md pb-gutter-sm md:pb-gutter-md border-b border-outline-variant">
                <span className="font-title text-title-md text-on-surface">
                  <span className="sm:hidden">Mon – Sat</span>
                  <span className="hidden sm:inline">Monday – Saturday</span>
                </span>
                <span className="font-mono text-mono-md text-primary tabular-nums">
                  {CLINIC_INFO.hoursWeekday}
                </span>
              </div>
              <div className="flex items-start justify-between gap-gutter-sm md:gap-gutter-md pb-gutter-sm md:pb-gutter-md border-b border-outline-variant">
                <span className="font-title text-title-md text-on-surface">Sunday</span>
                <span className="font-mono text-mono-md text-on-surface-variant tabular-nums">
                  {CLINIC_INFO.hoursSunday}
                </span>
              </div>
              <div className="flex items-start gap-gutter-sm">
                <MapPin className="w-5 h-5 text-primary mt-0.5 shrink-0" aria-hidden="true" />
                <div className="flex flex-col">
                  <span className="font-title text-title-md text-on-surface">
                    {CLINIC_INFO.clinicName}
                  </span>
                  <span className="font-body text-body-sm text-on-surface-variant">
                    {CLINIC_INFO.address}
                  </span>
                </div>
              </div>
            </ScrollReveal>
          </div>

          <ScrollReveal delayMs={120}>
            <Suspense
              fallback={
                <div
                  aria-label="Loading directions map"
                  className="w-full h-[320px] sm:h-[420px] lg:h-[460px] rounded-2xl border border-border-panel bg-surface-container-lowest flex items-center justify-center font-body text-body-sm text-muted"
                >
                  Loading clinic map…
                </div>
              }
            >
              <ClinicDirectionsMap />
            </Suspense>
          </ScrollReveal>
        </div>
      </section>

      {quickBookOpen && (
        <Suspense fallback={null}>
          <QuickBookingModal
            isOpen={quickBookOpen}
            onClose={() => setQuickBookOpen(false)}
            savedBookings={savedBookings}
            onSubmitBooking={onSubmitBooking}
          />
        </Suspense>
      )}
    </>
  );
}
