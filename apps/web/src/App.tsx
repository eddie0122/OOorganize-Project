import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router";
import { AuthProvider } from "./auth/AuthProvider.js";
import { PublicOnly } from "./auth/PublicOnly.js";
import { RequireAuth } from "./auth/RequireAuth.js";
import { SetupPage } from "./auth/SetupPage.js";
import { SignInPage } from "./auth/SignInPage.js";
import { AppLayout } from "./layout/AppLayout.js";
import { HomePage } from "./pages/HomePage.js";
import { NotFoundPage } from "./pages/NotFoundPage.js";
import { PagePage } from "./pages/PagePage.js";
import { TrashPage } from "./pages/TrashPage.js";

const PrototypeEditorPage = lazy(() => import("./pages/PrototypeEditorPage.js"));
const PrototypePage = lazy(() => import("./pages/PrototypePage.js"));

export function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route element={<PublicOnly mode="setup" />}>
          <Route path="setup" element={<SetupPage />} />
        </Route>
        <Route element={<PublicOnly mode="sign-in" />}>
          <Route path="sign-in" element={<SignInPage />} />
        </Route>
        <Route element={<AppLayout />}>
          <Route element={<RequireAuth />}>
            <Route index element={<HomePage />} />
            <Route path="trash" element={<TrashPage />} />
            <Route path="p/:pageId" element={<PagePage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
          <Route
            path="prototype/editor"
            element={
              <Suspense fallback={<p>Loading editor…</p>}>
                <PrototypeEditorPage />
              </Suspense>
            }
          />
          <Route
            path="prototype/page/:pageId"
            element={
              <Suspense fallback={<p>Loading editor…</p>}>
                <PrototypePage />
              </Suspense>
            }
          />
        </Route>
      </Routes>
    </AuthProvider>
  );
}
