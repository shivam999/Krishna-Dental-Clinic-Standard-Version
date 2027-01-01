import { Suspense, useEffect, useRef, useState } from 'react';
import { SmoothScrollRoot } from './components/MotionPrimitives';
import { ThemeProvider, useTheme } from './context/ThemeContext';
import {
  INITIAL_SHOUTOUTS,
  type BookingRequest,
  type PageRoute,
  type ShoutOutCategory,
  type ShoutOutItem,
} from './data/clinic';
import { getCachedSkin, loadSkin } from './skins/loader';
import { createServerBooking, type CreateServerBookingResponse } from './utils/bookingsApi';
import { installGlobalButtonPressEffect } from './utils/globalButtonPress';

const SHOUTOUTS_STORAGE_KEY = 'krishna_dental_shoutouts_v2';
const APPRECIATED_STORAGE_KEY = 'krishna_dental_shoutout_likes_v2';
const LEGACY_BOOKINGS_STORAGE_KEY = 'krishna_dental_bookings_v1';

const PUBLIC_PATH_MAP: Record<string, PageRoute> = {
  '/treatments': 'treatments',
  '/awards': 'awards',
  '/vision': 'vision',
  '/shoutout': 'shoutout',
  '/booking': 'booking',
  '/contact': 'contact',
  '/faq': 'faq',
  '/privacy': 'privacy',
  '/terms': 'terms',
};

function readInitialRoute(): PageRoute {
  const pathname = window.location.pathname.replace(/\/+$/, '') || '/';
  if (pathname in PUBLIC_PATH_MAP) {
    return PUBLIC_PATH_MAP[pathname];
  }
  if (pathname === '/desk') {
    return 'desk';
  }
  if (pathname === '/portals') {
    return 'portal-select';
  }
  if (pathname === '/staff' || pathname === '/staff/login') {
    return 'staff-login';
  }
  if (pathname === '/doctor' || pathname === '/doctor/login') {
    return 'doctor-login';
  }
  if (pathname === '/admin' || pathname === '/admin/login') {
    return 'admin-login';
  }
  if (pathname === '/staff/dashboard') {
    return 'staff-dashboard';
  }
  if (pathname === '/doctor/dashboard') {
    return 'doctor-dashboard';
  }
  if (pathname === '/admin/dashboard') {
    return 'admin-dashboard';
  }
  const hash = window.location.hash.replace('#', '');
  if (
    hash === 'treatments' ||
    hash === 'awards' ||
    hash === 'vision' ||
    hash === 'shoutout' ||
    hash === 'booking' ||
    hash === 'contact' ||
    hash === 'faq' ||
    hash === 'privacy' ||
    hash === 'terms' ||
    hash === 'desk' ||
    hash === 'portal-select' ||
    hash === 'staff-login' ||
    hash === 'doctor-login' ||
    hash === 'admin-login' ||
    hash === 'staff-dashboard' ||
    hash === 'doctor-dashboard' ||
    hash === 'admin-dashboard' ||
    hash === 'home'
  ) {
    return hash;
  }
  return 'home';
}

const PORTAL_PATH_MAP: Partial<Record<PageRoute, string>> = {
  desk: '/desk',
  'portal-select': '/portals',
  'staff-login': '/staff/login',
  'doctor-login': '/doctor/login',
  'admin-login': '/admin/login',
  'staff-dashboard': '/staff/dashboard',
  'doctor-dashboard': '/doctor/dashboard',
  'admin-dashboard': '/admin/dashboard',
};

function readStoredShoutOuts(): ShoutOutItem[] {
  // Public testimonials are disabled until genuine, consented reviews can be
  // stored and moderated by the clinic. Do not rehydrate legacy browser entries.
  return INITIAL_SHOUTOUTS;
}


function AppContent() {
  const { theme } = useTheme();
  const [, setSkinTick] = useState(0);
  const skin = getCachedSkin(theme);
  const [currentPage, setCurrentPage] = useState<PageRoute>(readInitialRoute);
  const [preselectedReason, setPreselectedReason] = useState<string | undefined>(undefined);
  const [bookingFormFocusTick, setBookingFormFocusTick] = useState(0);
  const [savedBookings, setSavedBookings] = useState<BookingRequest[]>([]);
  const [shoutouts, setShoutouts] = useState<ShoutOutItem[]>(readStoredShoutOuts);
  const [appreciatedIds, setAppreciatedIds] = useState<string[]>([]);
  const [mapsQuotaExceeded, setMapsQuotaExceeded] = useState(false);
  const internalNavigationRef = useRef(false);

  useEffect(() => {
    if (skin) return;
    let alive = true;
    loadSkin(theme)
      .then(() => {
        if (alive) setSkinTick((n) => n + 1);
      })
      .catch(() => {
        // The skin chunk could not be fetched (offline); the splash stays until a retry.
      });
    return () => {
      alive = false;
    };
  }, [theme, skin]);

  useEffect(() => {
    try {
      window.localStorage.removeItem(LEGACY_BOOKINGS_STORAGE_KEY);
      window.localStorage.removeItem(SHOUTOUTS_STORAGE_KEY);
      window.localStorage.removeItem(APPRECIATED_STORAGE_KEY);
    } catch {
      // Ignore storage access restrictions
    }
    return installGlobalButtonPressEffect();
  }, []);

  useEffect(() => {
    const handleQuotaExceeded = () => setMapsQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handleQuotaExceeded);
    return () => window.removeEventListener('gmp-quota-exceeded', handleQuotaExceeded);
  }, []);

  useEffect(() => {
    const syncFromLocation = () => {
      const nextPage = readInitialRoute();
      setCurrentPage(nextPage);
      if (internalNavigationRef.current) {
        internalNavigationRef.current = false;
      } else {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    };
    window.addEventListener('hashchange', syncFromLocation);
    window.addEventListener('popstate', syncFromLocation);
    return () => {
      window.removeEventListener('hashchange', syncFromLocation);
      window.removeEventListener('popstate', syncFromLocation);
    };
  }, []);

  useEffect(() => {
    const titles: Record<PageRoute, string> = {
      home: 'Krishna Dental Clinic — Chilakaluripet, Palnadu',
      treatments: 'Treatments & Services — Krishna Dental Clinic',
      awards: 'Awards & Certifications — Krishna Dental Clinic',
      vision: 'Vision & Clinical Philosophy — Krishna Dental Clinic',
      shoutout: 'Patient ShoutOuts — Krishna Dental Clinic',
      booking: 'Book an Appointment — Krishna Dental Clinic',
      contact: 'Contact & Directions — Krishna Dental Clinic',
      faq: 'Frequently Asked Questions — Krishna Dental Clinic',
      privacy: 'Privacy Policy — Krishna Dental Clinic',
      terms: 'Terms of Use — Krishna Dental Clinic',
      desk: 'Clinic Desk Bookings — Krishna Dental Clinic',
      'portal-select': 'Staff & Doctor Portals — Krishna Dental Clinic',
      'staff-login': 'Staff Portal Login — Krishna Dental Clinic',
      'doctor-login': 'Doctor Portal Login — Krishna Dental Clinic',
      'admin-login': 'Admin Portal Login — Krishna Dental Clinic',
      'staff-dashboard': 'Staff Portal Dashboard — Krishna Dental Clinic',
      'doctor-dashboard': 'Doctor Portal Dashboard — Krishna Dental Clinic',
      'admin-dashboard': 'Admin Portal Dashboard — Krishna Dental Clinic',
    };
    document.title = titles[currentPage];

    let robotsMeta = document.querySelector<HTMLMetaElement>('meta[name="robots"]');
    if (!robotsMeta) {
      robotsMeta = document.createElement('meta');
      robotsMeta.name = 'robots';
      document.head.appendChild(robotsMeta);
    }
    const isPrivateRoute = currentPage in PORTAL_PATH_MAP;
    robotsMeta.content = isPrivateRoute ? 'noindex,nofollow' : 'index,follow';
  }, [currentPage]);

  const handleNavigate = (
    page: PageRoute,
    options?: { reason?: string; scrollToForm?: boolean },
  ) => {
    if (page === 'booking') {
      setPreselectedReason(options?.reason);
      if (options?.scrollToForm) {
        setBookingFormFocusTick((prev) => prev + 1);
      } else {
        setBookingFormFocusTick(0);
      }
    }

    setCurrentPage(page);
    const targetPortalPath = PORTAL_PATH_MAP[page];
    const currentPath = window.location.pathname.replace(/\/+$/, '');
    if (targetPortalPath) {
      if (currentPath !== targetPortalPath) {
        window.history.pushState(null, '', targetPortalPath);
      }
    } else if (
      currentPath === '/desk' ||
      currentPath === '/portals' ||
      currentPath.startsWith('/admin') ||
      currentPath.startsWith('/staff') ||
      currentPath.startsWith('/doctor') ||
      currentPath in PUBLIC_PATH_MAP
    ) {
      window.history.pushState(null, '', page === 'home' ? '/' : `/#${page}`);
    } else {
      const nextHash = page === 'home' ? '' : `#${page}`;
      if (window.location.hash !== nextHash) {
        internalNavigationRef.current = true;
        window.location.hash = nextHash;
      }
    }
    if (!(page === 'booking' && options?.scrollToForm)) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleSubmitBooking = async (
    input: Omit<BookingRequest, 'id' | 'createdAt'>,
  ): Promise<CreateServerBookingResponse> => {
    const result = await createServerBooking(input);
    if (!result.ok) {
      return result;
    }

    setSavedBookings((prev) => [
      result.booking,
      ...prev.filter((b) => b.id !== result.booking.id),
    ]);
    return result;
  };

  const handleDismissSavedBooking = (id: string) => {
    setSavedBookings((prev) => prev.filter((b) => b.id !== id));
  };

  const handleToggleAppreciate = (id: string) => {
    const alreadyLiked = appreciatedIds.includes(id);
    const nextLiked = alreadyLiked
      ? appreciatedIds.filter((item) => item !== id)
      : [...appreciatedIds, id];
    const nextShoutouts = shoutouts.map((item) =>
      item.id === id
        ? { ...item, appreciations: Math.max(0, item.appreciations + (alreadyLiked ? -1 : 1)) }
        : item,
    );
    setAppreciatedIds(nextLiked);
    setShoutouts(nextShoutouts);
    // Appreciation counts remain session-only until a moderated server workflow exists.
  };

  const handleAddShoutOut = (input: {
    authorName: string;
    location: string;
    category: Exclude<ShoutOutCategory, 'all'>;
    treatment: string;
    rating: number;
    message: string;
  }) => {
    const monthYear = new Date().toLocaleDateString('en-US', {
      month: 'short',
      year: 'numeric',
    });
    const created: ShoutOutItem = {
      ...input,
      id: `so-${Date.now()}`,
      dateLabel: monthYear,
      appreciations: 1,
      // Visitor-submitted entries are not clinic-verified.
      verified: false,
    };
    const nextShoutouts = [created, ...shoutouts];
    const nextLiked = [...appreciatedIds, created.id];
    setShoutouts(nextShoutouts);
    setAppreciatedIds(nextLiked);
    // Visitor submissions remain in this browser session only and are not
    // published as clinic-verified testimonials.
  };

  if (!skin) {
    return (
      <div role="status" aria-live="polite" className="min-h-[100dvh] bg-surface text-on-surface-variant">
        <span className="sr-only">Loading…</span>
      </div>
    );
  }

  const {
    Header,
    Footer,
    HomePage,
    AwardsPage,
    BookingPage,
    ClinicDeskPage,
    ShoutOutPage,
    TreatmentsPage,
    VisionPage,
    ContactPage,
    FaqPage,
    PrivacyPage,
    TermsPage,
    PortalSelectionPage,
    StaffLoginPage,
    DoctorLoginPage,
    AdminLoginPage,
    StaffDashboardPage,
    DoctorDashboardPage,
    AdminDashboardPage,
  } = skin;

  return (
    <div className="min-h-screen min-h-[100dvh] flex flex-col bg-surface text-on-surface font-body overflow-x-clip">
      <a
        href="#main-content"
        className="skip-link"
      >
        Skip to main content
      </a>
      {mapsQuotaExceeded && (
        <div className="bg-urgent-bg border-b border-urgent-border text-urgent-text px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-urgent-strong hover:opacity-80"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}

      <Header
        currentPage={currentPage}
        onNavigate={handleNavigate}
        savedCount={savedBookings.length}
      />

      <main id="main-content" tabIndex={-1} className="flex-1 page-transition" key={currentPage}>
        {currentPage === 'home' && (
          <HomePage
            onNavigate={handleNavigate}
            savedBookings={savedBookings}
            onSubmitBooking={handleSubmitBooking}
          />
        )}
        {currentPage !== 'home' && (
          <Suspense
            fallback={
              <div
                role="status"
                aria-live="polite"
                className="max-w-6xl mx-auto px-gutter-md md:px-page-margin py-gutter-xl min-h-[45vh] flex flex-col gap-gutter-lg"
              >
                <div className="rounded-2xl bg-surface-container-low border border-outline-variant p-gutter-lg md:p-gutter-xl flex flex-col gap-gutter-md animate-pulse motion-reduce:animate-none">
                  <div className="h-4 w-36 rounded-full bg-surface-variant" />
                  <div className="h-9 w-2/3 max-w-md rounded-xl bg-surface-variant" />
                  <div className="h-4 w-full max-w-xl rounded-full bg-surface-variant" />
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-gutter-md animate-pulse motion-reduce:animate-none">
                  <div className="h-36 rounded-2xl bg-surface-container-lowest border border-outline-variant" />
                  <div className="h-36 rounded-2xl bg-surface-container-lowest border border-outline-variant" />
                </div>
                <p className="text-center font-body text-body-sm text-on-surface-variant">
                  Loading section…
                </p>
              </div>
            }
          >
            {currentPage === 'treatments' && <TreatmentsPage onNavigate={handleNavigate} />}
            {currentPage === 'awards' && <AwardsPage onNavigate={handleNavigate} />}
            {currentPage === 'vision' && <VisionPage onNavigate={handleNavigate} />}
            {currentPage === 'contact' && <ContactPage onNavigate={handleNavigate} />}
            {currentPage === 'faq' && <FaqPage onNavigate={handleNavigate} />}
            {currentPage === 'privacy' && <PrivacyPage onNavigate={handleNavigate} />}
            {currentPage === 'terms' && <TermsPage onNavigate={handleNavigate} />}
            {currentPage === 'shoutout' && (
              <ShoutOutPage
                shoutouts={shoutouts}
                appreciatedIds={appreciatedIds}
                onToggleAppreciate={handleToggleAppreciate}
                onAddShoutOut={handleAddShoutOut}
                onNavigate={handleNavigate}
              />
            )}
            {currentPage === 'booking' && (
              <BookingPage
                initialReason={preselectedReason}
                scrollToFormTrigger={bookingFormFocusTick}
                savedBookings={savedBookings}
                onSubmitBooking={handleSubmitBooking}
                onDismissSavedBooking={handleDismissSavedBooking}
              />
            )}
            {currentPage === 'desk' && <ClinicDeskPage />}
            {currentPage === 'portal-select' && <PortalSelectionPage onNavigate={handleNavigate} />}
            {currentPage === 'staff-login' && <StaffLoginPage onNavigate={handleNavigate} />}
            {currentPage === 'doctor-login' && <DoctorLoginPage onNavigate={handleNavigate} />}
            {currentPage === 'admin-login' && (
              <AdminLoginPage onNavigate={(route) => handleNavigate(route)} />
            )}
            {currentPage === 'staff-dashboard' && <StaffDashboardPage onNavigate={handleNavigate} />}
            {currentPage === 'doctor-dashboard' && <DoctorDashboardPage onNavigate={handleNavigate} />}
            {currentPage === 'admin-dashboard' && (
              <AdminDashboardPage onNavigate={(route, reason) => handleNavigate(route, { reason })} />
            )}
          </Suspense>
        )}
      </main>

      <Footer onNavigate={handleNavigate} />
    </div>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <SmoothScrollRoot>
        <AppContent />
      </SmoothScrollRoot>
    </ThemeProvider>
  );
}
