import { lazy, Suspense } from "react";
import { Route, Routes } from "react-router";
import { AppLayout } from "./layout/AppLayout.js";
import { HomePage } from "./pages/HomePage.js";
import { NotFoundPage } from "./pages/NotFoundPage.js";
import { PagePlaceholder } from "./pages/PagePlaceholder.js";

const PrototypeEditorPage = lazy(() => import("./pages/PrototypeEditorPage.js"));
const PrototypePage = lazy(() => import("./pages/PrototypePage.js"));

export function App() {
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<HomePage />} />
        <Route path="p/:pageId" element={<PagePlaceholder />} />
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
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
