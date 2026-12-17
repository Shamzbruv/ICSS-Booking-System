// src/App.jsx — Root routing with lazy loading for performance
import { Routes, Route, Navigate } from 'react-router-dom';
import { lazy, Suspense } from 'react';
import LoadingOverlay from './components/ui/LoadingOverlay';

const OnboardingWizard  = lazy(() => import('./pages/OnboardingWizard/OnboardingWizard'));
const ThemeSelector     = lazy(() => import('./pages/ThemeSelector/ThemeSelector'));
const EditorCanvas      = lazy(() => import('./pages/Editor/EditorCanvas'));
const ProvisioningWait  = lazy(() => import('./pages/ProvisioningWait/ProvisioningWait'));
const CustomThemeRequest = lazy(() => import('./pages/CustomThemeRequest/CustomThemeRequest'));
const PublicBookingPage = lazy(() => import('./pages/PublicBookingPage/PublicBookingPage'));
const DemoSite          = lazy(() => import('./pages/DemoSite/DemoSite'));
const ManageBooking     = lazy(() => import('./pages/ManageBooking/ManageBooking'));
const ConsultationPage = lazy(() => import('./pages/Consultations/ConsultationPage'));
const PlatformConsole   = lazy(() => import('./pages/PlatformConsole/PlatformConsole'));
const ForgotPassword    = lazy(() => import('./pages/Auth/ForgotPassword'));
const ResetPassword     = lazy(() => import('./pages/Auth/ResetPassword'));

// On a verified custom domain the server embeds the business it belongs to. The website then
// lives at the domain root (/, /about, /book …) instead of /:slug, and no ICSS pages are routed.
function readCustomHost() {
  try {
    const node = document.getElementById('tenant-host');
    const data = node ? JSON.parse(node.textContent) : null;
    return data && typeof data.slug === 'string' && data.host === window.location.hostname ? data : null;
  } catch {
    return null;
  }
}

const customHost = readCustomHost();

function App() {
  if (customHost) {
    return (
      <Suspense fallback={<LoadingOverlay />}>
        <Routes>
          <Route path="/manage" element={<ManageBooking />} />
          <Route path="/:page?" element={<PublicBookingPage hostSlug={customHost.slug} />} />
          <Route path="*" element={<PublicBookingPage hostSlug={customHost.slug} notFound />} />
        </Routes>
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<LoadingOverlay />}>
      <Routes>
        {/* / is the marketing homepage — served by Express static (public/index.html).
            If someone hits the SPA root in dev, redirect to onboarding. */}
        <Route path="/"             element={<Navigate to="/onboarding" replace />} />
        <Route path="/onboarding"   element={<OnboardingWizard />} />
        <Route path="/themes"       element={<ThemeSelector />} />
        <Route path="/provisioning" element={<ProvisioningWait />} />
        <Route path="/editor"       element={<EditorCanvas />} />
        <Route path="/custom-theme" element={<CustomThemeRequest />} />
        {/* Platform Owner Console — must be before /:slug wildcard */}
        <Route path="/platform"         element={<PlatformConsole />} />
        <Route path="/forgot-password"  element={<ForgotPassword />} />
        <Route path="/reset-password"   element={<ResetPassword />} />
        {/* Live template demos (theme picker, landing page, builder playground) */}
        <Route path="/demo/:themeKey/:page?" element={<DemoSite />} />
        {/* Customer self-service link from booking emails: reschedule or cancel */}
        <Route path="/manage" element={<ManageBooking />} />
        <Route path="/consultation" element={<ConsultationPage />} />
        <Route path="/consultation/manage" element={<ConsultationPage />} />
        {/* Tenant websites: /:slug (home), /:slug/about, /:slug/gallery, /:slug/book */}
        <Route path="/:slug/:page?"     element={<PublicBookingPage />} />
      </Routes>
    </Suspense>
  );
}

export default App;
