import type { Metadata } from "next";
import Link from "next/link";
import { Card, PageHeader } from "../../../_components/ui.tsx";
import { consoleService } from "../../../_lib/console.ts";
import { requireChatAccess } from "../../../_lib/session.ts";
import { ReflectionOverrides, ReflectionSettingsForm } from "../_components/settings-form.tsx";

export const metadata: Metadata = { title: "Reflection settings" };

/** How finished turns become lessons (ADR 0028): sampling, approval and the two agents' models. */
export default async function ReflectionSettingsPage() {
  const access = await requireChatAccess();
  const { settings, overrides } = await consoleService().reflectionSettings(access);
  return (
    <main className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-6 py-8">
        <PageHeader
          title="Reflection settings"
          description="Which finished turns a reflector reads, who approves what the curator accepts, and the models both run on."
          actions={
            <Link
              href="/dashboard/memory"
              className="text-sm font-medium text-brand-text hover:underline"
            >
              ← Back to Memory
            </Link>
          }
        />
        <div className="space-y-6">
          <Card title="Reflection">
            <ReflectionSettingsForm settings={settings} />
          </Card>
          <Card title="A chat prompt's own rates">
            <ReflectionOverrides overrides={overrides} settings={settings} />
          </Card>
        </div>
      </div>
    </main>
  );
}
