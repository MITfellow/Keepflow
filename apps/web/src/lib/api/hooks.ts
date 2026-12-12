"use client";

/** TanStack Query hooks per resource (brief §11). Server state only —
 *  UI state lives in zustand (compare tray, recents, sheet steps). */
import { useQuery } from "@tanstack/react-query";
import { api } from "./client";
import type { ChartKind, SearchParams } from "./contract";

export const useMe = () => useQuery({ queryKey: ["me"], queryFn: api.me });
export const useAgents = (params: Partial<SearchParams> = {}) =>
  useQuery({ queryKey: ["agents", params], queryFn: () => api.agents(params) });
export const useCategories = () =>
  useQuery({ queryKey: ["categories"], queryFn: () => api.categories() });
export const useAgent = (slug: string) =>
  useQuery({ queryKey: ["agent", slug], queryFn: () => api.agent(slug), enabled: Boolean(slug) });
export const useAgentReviews = (slug: string, sort = "most_helpful") =>
  useQuery({ queryKey: ["reviews", slug, sort], queryFn: () => api.agentReviews(slug, sort), enabled: Boolean(slug) });
export const useTeams = () =>
  useQuery({ queryKey: ["teams"], queryFn: () => api.teams() });
export const useTeam = (slug: string) =>
  useQuery({ queryKey: ["team", slug], queryFn: () => api.team(slug), enabled: Boolean(slug) });
export const useTools = (type?: string) =>
  useQuery({ queryKey: ["tools", type ?? "all"], queryFn: () => api.tools(type) });
export const useTool = (slug: string) =>
  useQuery({ queryKey: ["tool", slug], queryFn: () => api.tool(slug), enabled: Boolean(slug) });
export const useStories = () =>
  useQuery({ queryKey: ["stories"], queryFn: () => api.stories() });
export const useStory = (slug: string) =>
  useQuery({ queryKey: ["story", slug], queryFn: () => api.story(slug), enabled: Boolean(slug) });
export const usePublisher = (slug: string) =>
  useQuery({ queryKey: ["publisher", slug], queryFn: () => api.publisher(slug), enabled: Boolean(slug) });
export const useCharts = (kind: ChartKind) =>
  useQuery({ queryKey: ["charts", kind], queryFn: () => api.charts(kind) });
export const useSearch = (params: SearchParams | null) =>
  useQuery({
    queryKey: ["search", params],
    queryFn: () => api.search(params as SearchParams),
    enabled: Boolean(params?.q),
    // Previous results stay visible while new ones load (brief §9.5).
    placeholderData: (prev) => prev,
  });
export const useAutocomplete = (q: string) =>
  useQuery({
    queryKey: ["autocomplete", q],
    queryFn: () => api.autocomplete(q),
    enabled: q.length > 0,
  });
export const useInstallations = () =>
  useQuery({ queryKey: ["installations"], queryFn: () => api.installations() });
export const useUpdates = () =>
  useQuery({ queryKey: ["updates"], queryFn: () => api.updates() });
export const useWishlist = () =>
  useQuery({ queryKey: ["wishlist"], queryFn: () => api.wishlist() });
export const useApprovals = () =>
  useQuery({ queryKey: ["approvals"], queryFn: () => api.approvals() });
export const useRuns = (status?: string) =>
  useQuery({ queryKey: ["runs", status ?? "all"], queryFn: () => api.runs(status) });
export const useLedger = () =>
  useQuery({ queryKey: ["ledger"], queryFn: () => api.ledger() });
export const useInvoices = () =>
  useQuery({ queryKey: ["invoices"], queryFn: () => api.invoices() });
export const usePaymentMethods = () =>
  useQuery({ queryKey: ["paymentMethods"], queryFn: () => api.paymentMethods() });
export const useAudit = () =>
  useQuery({ queryKey: ["audit"], queryFn: () => api.audit() });
export const useNotifications = () =>
  useQuery({ queryKey: ["notifications"], queryFn: () => api.notifications() });
export const useSubscriptions = () =>
  useQuery({ queryKey: ["subscriptions"], queryFn: () => api.subscriptions() });
export const useDevices = () =>
  useQuery({ queryKey: ["devices"], queryFn: () => api.listDevices() });
