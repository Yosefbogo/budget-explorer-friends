import { createRoot } from "react-dom/client";
import BooksApp from "./books_ui";
import { AppHeader } from "./chrome";
import TripPage from "./live/TripPage";

// /budget/trip is Trip Mode: a page of its own with no tab bar, so the other pages stay
// exactly as they are. It is in LIVE_SLUGS (cf/src/worker_head.js) but not in PAGES.
function isTripPath(): boolean {
  try { return /\/trip\/?$/.test(window.location.pathname); } catch (e) { return false; }
}

function App() {
  if (isTripPath()) {
    // One screen tall: the Trip add-spend screen is a fixed flex column that does not scroll
    // (TripPage decides between the one-screen entry and the old scrolling "full" page).
    return (
      <div style={{ height: "100dvh", maxHeight: "100dvh", display: "flex", flexDirection: "column", overflow: "hidden" }}>
        <AppHeader title="Trip" />
        <TripPage />
      </div>
    );
  }
  return (
    <>
      <AppHeader />
      <BooksApp />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
