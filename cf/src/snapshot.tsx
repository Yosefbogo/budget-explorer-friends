import React from "react";
import { createRoot } from "react-dom/client";
import BudgetExplorer from "./app.generated";
import { AppHeader } from "./chrome";

// The sheet's More menu only appears when this function exists. The live app is a separate bundle.
if (typeof window !== "undefined") (window as any).__BX_BOOKS__ = function BooksStub() { return null; };

function App() {
  return (
    <>
      <AppHeader title="Budget Grok" />
      <BudgetExplorer />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
