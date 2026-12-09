/** Subscription plans (M8). Prices are integer minor units (USD cents). */
export interface Plan {
  id: string;
  name: string;
  priceMinor: number;
  currency: string;
  renewsEveryDays: number;
}

export const PLANS: Plan[] = [
  { id: "free", name: "Free", priceMinor: 0, currency: "USD", renewsEveryDays: 0 },
  { id: "plus", name: "Plus", priceMinor: 1200, currency: "USD", renewsEveryDays: 30 },
  { id: "pro", name: "Pro", priceMinor: 2900, currency: "USD", renewsEveryDays: 30 },
  { id: "team", name: "Team", priceMinor: 5900, currency: "USD", renewsEveryDays: 30 },
];

export function planById(id: string): Plan | undefined {
  return PLANS.find((p) => p.id === id);
}
