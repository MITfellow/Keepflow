"use client";

import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Compass, Warning } from "phosphor-react";
import { Button } from "@/components/ui/Button";
import { SearchField } from "@/components/ui/FormFields";
import { StateBlock } from "@/components/ui/Feedback";

/** 404 (brief §9.20): calm explanation, search, and useful links. */
export default function NotFound() {
  const router = useRouter();
  const [q, setQ] = React.useState("");
  return (
    <StateBlock
      icon={<Compass size={64} weight="light" aria-hidden />}
      title="We can't find that page"
      body="The link may be old, or the page moved. Search the store, or start from Discover."
      action={
        <div className="flex w-full max-w-sm flex-col items-center gap-4">
          <form
            className="w-full"
            onSubmit={(e) => {
              e.preventDefault();
              if (q.trim()) router.push(`/search?q=${encodeURIComponent(q.trim())}`);
            }}
          >
            <SearchField label="Search" placeholder="Search agents, teams, tools" value={q} onChange={setQ} onCancel={() => setQ("")} />
          </form>
          <div className="flex gap-2">
            <Button asChild variant="tonal">
              <Link href="/">Discover</Link>
            </Button>
            <Button asChild variant="secondary">
              <Link href="/agents">Browse agents</Link>
            </Button>
          </div>
          <span className="hidden">
            <Warning size={1} aria-hidden />
          </span>
        </div>
      }
    />
  );
}
