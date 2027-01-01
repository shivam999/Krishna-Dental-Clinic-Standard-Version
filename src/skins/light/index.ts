import { lazy } from 'react';
import type { Skin } from '../types';
import { Footer } from './components/Footer';
import { Header } from './components/Header';
import { HomePage } from './pages/HomePage';

/**
 * Light skin: the v8 "clinical teal and crisp white" presentation layer.
 * It must stay prop-compatible with the dark skin (enforced by the Skin type).
 */
export const lightSkin: Skin = {
  Header,
  Footer,
  HomePage,
  AwardsPage: lazy(() => import('./pages/AwardsPage').then((m) => ({ default: m.AwardsPage }))),
  BookingPage: lazy(() => import('./pages/BookingPage').then((m) => ({ default: m.BookingPage }))),
  ClinicDeskPage: lazy(() => import('./pages/ClinicDeskPage').then((m) => ({ default: m.ClinicDeskPage }))),
  PortalSelectionPage: lazy(() =>
    import('../../components/portals/PortalLoginPages').then((m) => ({
      default: m.PortalSelectionPage,
    })),
  ),
  StaffLoginPage: lazy(() =>
    import('../../components/portals/PortalLoginPages').then((m) => ({
      default: m.StaffLoginPage,
    })),
  ),
  DoctorLoginPage: lazy(() =>
    import('../../components/portals/PortalLoginPages').then((m) => ({
      default: m.DoctorLoginPage,
    })),
  ),
  AdminLoginPage: lazy(() =>
    import('../../components/portals/PortalLoginPages').then((m) => ({ default: m.AdminLoginPage })),
  ),
  StaffDashboardPage: lazy(() =>
    import('../../components/portals/StaffDashboardPage').then((m) => ({
      default: m.StaffDashboardPage,
    })),
  ),
  DoctorDashboardPage: lazy(() =>
    import('../../components/portals/DoctorDashboardPage').then((m) => ({
      default: m.DoctorDashboardPage,
    })),
  ),
  AdminDashboardPage: lazy(() =>
    import('../../components/portals/AdminDashboardPage').then((m) => ({ default: m.AdminDashboardPage })),
  ),
  ShoutOutPage: lazy(() => import('./pages/ShoutOutPage').then((m) => ({ default: m.ShoutOutPage }))),
  TreatmentsPage: lazy(() => import('./pages/TreatmentsPage').then((m) => ({ default: m.TreatmentsPage }))),
  VisionPage: lazy(() => import('./pages/VisionPage').then((m) => ({ default: m.VisionPage }))),
  ContactPage: lazy(() => import('./pages/ContactPage').then((m) => ({ default: m.ContactPage }))),
  FaqPage: lazy(() => import('./pages/FaqPage').then((m) => ({ default: m.FaqPage }))),
  PrivacyPage: lazy(() => import('./pages/PrivacyPage').then((m) => ({ default: m.PrivacyPage }))),
  TermsPage: lazy(() => import('./pages/TermsPage').then((m) => ({ default: m.TermsPage }))),
};

export default lightSkin;
