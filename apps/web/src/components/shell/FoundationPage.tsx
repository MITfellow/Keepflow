import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { PageHeader } from "./AppShell";
import { StateBlock } from "@/components/ui/Feedback";
import { Button } from "@/components/ui/Button";
import { Icon, type IconName } from "@/components/ui/Icon";

/** Honest P1 route shell: real shell + header, content arrives in its phase (§3.2). */
export async function FoundationPage({
  title,
  iconName,
}: {
  title: string;
  iconName: IconName;
}) {
  const s = await getTranslations("shell");
  return (
    <>
      <PageHeader title={title} />
      <StateBlock
        icon={<Icon name={iconName} size={64} weight="light" />}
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
