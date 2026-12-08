import { getLocale, getTranslations } from "next-intl/server";
import { PageHeader } from "@/components/shell/AppShell";
import { StateBlock } from "@/components/ui/Feedback";
import { Button } from "@/components/ui/Button";
import { Icon } from "@/components/ui/Icon";
import Link from "next/link";

export default async function DiscoverPage() {
  const t = await getTranslations("nav");
  const s = await getTranslations("shell");
  const locale = await getLocale();
  const today = new Intl.DateTimeFormat(locale, {
    weekday: "long",
    month: "long",
    day: "numeric",
  }).format(new Date());

  return (
    <>
      <PageHeader title={t("discover")} contextLine={today} />
      <StateBlock
        icon={<Icon name="compass" size={64} weight="light" />}
        title={s("foundationTitle")}
        body={s("foundationBody")}
        action={
          <Button asChild variant="tonal">
            <Link href="/design">View the design system</Link>
          </Button>
        }
      />
    </>
  );
}
