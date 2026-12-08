import { FoundationPage } from "@/components/shell/FoundationPage";

export default async function SearchPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string }>;
}) {
  const { q } = await searchParams;
  return (
    <FoundationPage
      title={q ? `“${q}”` : "Search"}
      iconName="magnifying-glass"
    />
  );
}
