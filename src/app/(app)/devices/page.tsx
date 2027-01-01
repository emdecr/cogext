// ============================================================================
// DEVICES PAGE ( /devices )
// ============================================================================
//
// Your keys for Apple Shortcuts, and how to build the Shortcuts that use them.
// The server's address comes from the request, so the production domain never
// has to be written down in the repo.
// ============================================================================

import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
import DeviceKeyForm from "@/components/device-key-form";
import { revokeDeviceKeyAction } from "@/lib/actions/device-keys";
import { getSession } from "@/lib/auth/session";
import { formatRelative, formatUtc } from "@/lib/backups/parse";
import { listDeviceKeys } from "@/lib/device-keys";
import { MAX_IMAGE_MB } from "@/lib/image-limits";

export const metadata: Metadata = { title: "Devices · CogExt" };

const card =
  "rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900";
const heading = "text-lg font-semibold text-gray-900 dark:text-gray-100";
const code =
  "break-all rounded bg-gray-100 px-1 py-0.5 font-mono text-xs dark:bg-gray-800";
const steps = "mt-2 list-decimal space-y-2 pl-5";

function When({ date, now }: { date: Date; now: Date }) {
  const iso = date.toISOString();
  return (
    <time dateTime={iso} title={formatUtc(iso)}>
      {formatRelative(iso, now)}
    </time>
  );
}

async function captureUrl(): Promise<string> {
  const h = await headers();
  const host = h.get("host") ?? "your-server";
  const isLocal = /^(localhost|127\.0\.0\.1)(:|$)/.test(host);
  const proto = h.get("x-forwarded-proto") ?? (isLocal ? "http" : "https");
  return `${proto}://${host}/api/capture`;
}

export default async function DevicesPage() {
  // Defense in depth: the proxy already checked.
  const session = await getSession();
  if (!session) redirect("/login");

  const [keys, url] = await Promise.all([
    listDeviceKeys(session.userId),
    captureUrl(),
  ]);
  const now = new Date();

  return (
    <div className="min-h-page bg-gray-50 p-4 dark:bg-gray-950 md:p-8">
      <div className="mx-auto max-w-2xl space-y-6 text-sm text-gray-700 dark:text-gray-300">
        <div>
          <div className="flex items-center justify-between gap-4">
            <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">
              Devices
            </h1>
            <Link
              href="/quick"
              className="rounded-md bg-gray-200 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-300 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700"
            >
              Quick add
            </Link>
          </div>
          <p className="mt-2">
            A key lets an Apple Shortcut save to CogExt without logging in: from
            another app&apos;s share sheet, with Siri, or from the Action
            Button. It can add records and nothing else.
          </p>
        </div>

        <section className={card}>
          <DeviceKeyForm />
        </section>

        <section className={card}>
          <h2 className={heading}>Your keys</h2>
          {keys.length === 0 ? (
            <p className="mt-2 text-gray-500 dark:text-gray-400">No keys yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-gray-200 dark:divide-gray-800">
              {keys.map((key) => (
                <li
                  key={key.id}
                  className={`flex items-center justify-between gap-4 py-3 ${
                    key.revokedAt ? "opacity-60" : ""
                  }`}
                >
                  <div className="min-w-0">
                    <p className="break-words font-medium text-gray-900 dark:text-gray-100">
                      {key.name}{" "}
                      <span className="font-mono text-xs font-normal text-gray-500 dark:text-gray-400">
                        …{key.hint}
                      </span>
                    </p>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      Made <When date={key.createdAt} now={now} />
                      {" · "}
                      {key.lastUsedAt ? (
                        <>
                          last used <When date={key.lastUsedAt} now={now} />
                        </>
                      ) : (
                        "never used"
                      )}
                    </p>
                  </div>
                  {key.revokedAt ? (
                    <span className="text-xs">Revoked</span>
                  ) : (
                    <form action={revokeDeviceKeyAction}>
                      <input type="hidden" name="id" value={key.id} />
                      <button
                        type="submit"
                        aria-label={`Revoke ${key.name}`}
                        className="rounded-md px-3 py-1.5 text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950"
                      >
                        Revoke
                      </button>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className={card}>
          <h2 className={heading}>Save to CogExt (share sheet)</h2>
          <ol className={steps}>
            <li>
              Make a key above and copy it. Then open the <b>Shortcuts</b> app
              and create a new shortcut named <b>Save to CogExt</b>.
            </li>
            <li>
              Open its details (the ⓘ button) and turn on{" "}
              <b>Show in Share Sheet</b>. Set it to receive only <b>URLs</b> and{" "}
              <b>Text</b>.
            </li>
            <li>
              Add <b>Get Contents of URL</b> with this address:{" "}
              <code className={code}>{url}</code>
            </li>
            <li>
              Expand that action and set <b>Method</b> to POST. Under{" "}
              <b>Headers</b>, add <code className={code}>Authorization</code>{" "}
              with the value <code className={code}>Bearer</code>, a space, then
              your key.
            </li>
            <li>
              Set <b>Request Body</b> to JSON and add a <b>Text</b> field named{" "}
              <code className={code}>text</code>, with <b>Shortcut Input</b> as
              its value.
            </li>
            <li>
              Add <b>Get Dictionary Value</b> for the key{" "}
              <code className={code}>message</code>, then{" "}
              <b>Show Notification</b> with the result. It says what was saved,
              or what went wrong.
            </li>
          </ol>
          <p className="mt-3">
            A shared link is saved as a link, with its title looked up. Any
            other text becomes a note.
          </p>
        </section>

        <section className={card}>
          <h2 className={heading}>Quick thought (Siri, Action Button)</h2>
          <ol className={steps}>
            <li>
              Duplicate the shortcut above, turn off <b>Show in Share Sheet</b>,
              and name it what you&apos;ll say, like <b>Quick thought</b>.
            </li>
            <li>
              Add <b>Ask for Input</b> (Text) as the first action, and use its
              answer as the <code className={code}>text</code> field.
            </li>
            <li>
              Say &ldquo;Hey Siri, quick thought&rdquo;, or choose it in{" "}
              <b>Settings → Action Button → Shortcut</b>.
            </li>
          </ol>
        </section>

        <section className={card}>
          <h2 className={heading}>Save photo (share sheet)</h2>
          <ol className={steps}>
            <li>
              Duplicate <b>Save to CogExt</b>, name it <b>Save photo</b>, and set
              it to receive only <b>Images</b>.
            </li>
            <li>
              Add <b>Convert Image</b> as the first action, set to <b>JPEG</b>.
              iPhone photos are often HEIC, which CogExt can&apos;t read.
            </li>
            <li>
              In <b>Get Contents of URL</b>, change <b>Request Body</b> to Form.
              Add a <b>File</b> field named <code className={code}>photo</code>,
              with <b>Converted Image</b> as its value.
            </li>
            <li>
              To add a caption, put <b>Ask for Input</b> before{" "}
              <b>Get Contents of URL</b>, and use its answer in a <b>Text</b>{" "}
              field named <code className={code}>text</code>.
            </li>
          </ol>
          <p className="mt-3">
            Share one photo at a time, up to {MAX_IMAGE_MB}MB. If one is too big,
            add <b>Resize Image</b> after the convert step.
          </p>
        </section>

        <section className={card}>
          <h2 className={heading}>Optional fields</h2>
          <ul className="mt-2 space-y-2">
            <li>
              <code className={code}>type</code>: note, link or quote. Left out,
              it&apos;s picked from the text.
            </li>
            <li>
              <code className={code}>url</code>: a link in its own field, with{" "}
              <code className={code}>text</code> as your comment.
            </li>
            <li>
              <code className={code}>author</code>: who said or wrote it.
            </li>
            <li>
              <code className={code}>note</code>: your own note on the record.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}
