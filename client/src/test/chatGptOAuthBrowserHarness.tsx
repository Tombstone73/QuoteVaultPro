import React from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../lib/queryClient";
import Login from "../pages/login";
import { ChatGptExternalConnectionCard } from "../components/settings/ChatGptExternalConnectionCard";

const view = new URLSearchParams(window.location.search).get("view");
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <BrowserRouter>{view === "settings" ? <ChatGptExternalConnectionCard /> : <Login />}</BrowserRouter>
  </QueryClientProvider>,
);
