// CloseCode (see FORK.md): Settings › Connected devices. Lists the devices paired with the server through a pairing
// code (GET /api/experimental/devices), with what they are, when they paired and when they were last active, and
// revokes their access one by one or all at once (DELETE /api/experimental/devices/:id).

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// The app's own measures: `features/settings/src/rows.rs`. The settings page that holds this one draws its title, 16
// above: the introduction comes up by 8 to sit as close to it as a description does.
const TITLE = Object.freeze({ size: 13, weight: "medium", lineHeight: 16, tracking: -0.04, color: "text-chrome", truncate: true, shrink: true, minW: 0 });
const MUTED = Object.freeze({ size: 13, weight: "regular", lineHeight: 18, tracking: -0.04, color: "text-muted", w: "full", wrap: true });
const DETAIL = Object.freeze({ size: 12, lineHeight: 16, color: "text-muted", truncate: true, shrink: true, minW: 0 });

const REFRESH_SECONDS = 4;

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Server = ctx.GetService("Server");
    const Toast = ctx.GetService("Toast");
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const App = ctx.GetService("App");
    const changed = ctx.CreateSignal();

    // `phase`: idle (nothing read yet), loading, ready, failed. `busy`: the ids being revoked now.
    const store = { phase: "idle", devices: [], error: null, busy: new Set() };
    let disposed = false;
    ctx.Disposing.Connect(() => {
        disposed = true;
    });

    function redraw() {
        if (!disposed) {
            changed.Fire();
        }
    }

    function failure(res) {
        if (!res) {
            return I18n.T("offline");
        }
        const json = res.json && typeof res.json === "object" ? res.json : null;
        return (json && (json.message || (json.error && json.error.message))) || res.error || `HTTP ${res.status}`;
    }

    async function load() {
        store.phase = "loading";
        redraw();
        await read();
    }

    async function read() {
        const res = await Server.RequestAsync("GET", "/api/experimental/devices");
        if (disposed) {
            return;
        }
        if (res && res.ok && res.json && Array.isArray(res.json.data)) {
            store.devices = res.json.data;
            store.phase = "ready";
            store.error = null;
        } else {
            store.phase = "failed";
            store.error = failure(res);
        }
        redraw();
    }

    // A phone pairs from the dialog above the list, and nothing tells this window: read it again while the page is open.
    const shown = (route) => route.kind === "settings" && /pairing|devices/.test(route.settingsPage || "");
    let watching = false;
    async function watch(route) {
        if (watching || !shown(route)) {
            return;
        }
        watching = true;
        while (!disposed && shown(App.Route())) {
            if (store.phase !== "loading" && store.busy.size === 0) {
                await read();
            }
            await task.wait(REFRESH_SECONDS);
        }
        watching = false;
    }
    App.RouteChanged.Connect((route) => task.spawn(() => watch(route)));

    async function revoke(device) {
        store.busy.add(device.id);
        redraw();
        const res = await Server.RequestAsync("DELETE", `/api/experimental/devices/${encodeURIComponent(device.id)}`);
        store.busy.delete(device.id);
        if (disposed) {
            return false;
        }
        if (res && res.ok) {
            store.devices = store.devices.filter((d) => d.id !== device.id);
            redraw();
            return true;
        }
        Toast.Error(I18n.T("revokeFailed"), failure(res));
        redraw();
        return false;
    }

    // What the device is, from the user agent its browser sent when it paired.
    function label(device) {
        const ua = device.userAgent || "";
        const os = /iPhone/.test(ua)
            ? "iPhone"
            : /iPad/.test(ua)
              ? "iPad"
              : /Android/.test(ua)
                ? "Android"
                : /Macintosh|Mac OS X/.test(ua)
                  ? "Mac"
                  : /Windows/.test(ua)
                    ? "Windows"
                    : /Linux/.test(ua)
                      ? "Linux"
                      : null;
        const browser = /Edg\//.test(ua)
            ? "Edge"
            : /CriOS|Chrome\//.test(ua)
              ? "Chrome"
              : /FxiOS|Firefox\//.test(ua)
                ? "Firefox"
                : /Safari\//.test(ua)
                  ? "Safari"
                  : null;
        if (os && browser) {
            return `${os} · ${browser}`;
        }
        return os || browser || I18n.T("unknown");
    }

    // In the app's language and the computer's time zone: a plugin's own Date reads UTC.
    function ago(ms) {
        const minutes = Math.floor((Date.now() - ms) / 60000);
        if (minutes < 1) {
            return I18n.T("justNow");
        }
        if (minutes < 60) {
            return I18n.RelativeTime(-minutes, "minute");
        }
        if (minutes < 48 * 60) {
            return I18n.RelativeTime(-Math.floor(minutes / 60), "hour");
        }
        return I18n.RelativeTime(-Math.floor(minutes / 1440), "day");
    }

    function confirmRevoke(device) {
        task.spawn(async () => {
            const body = device.current ? `${I18n.T("confirmBody")} ${I18n.T("confirmSelf")}` : I18n.T("confirmBody");
            const ok = await Dialog.ConfirmAsync({
                title: I18n.T("confirmTitle", { device: label(device) }),
                body,
                confirmLabel: I18n.T("revoke"),
                destructive: true,
            });
            if (ok && (await revoke(device))) {
                Toast.Success(I18n.T("revoked"), label(device));
            }
        });
    }

    function confirmRevokeAll() {
        const all = store.devices.slice();
        task.spawn(async () => {
            const ok = await Dialog.ConfirmAsync({
                title: I18n.T("confirmAllTitle"),
                body: I18n.T("confirmAllBody", { count: all.length }),
                confirmLabel: I18n.T("revokeAll"),
                destructive: true,
            });
            if (!ok) {
                return;
            }
            // The device this window runs on goes last, so it can still revoke the others.
            const ordered = all.filter((d) => !d.current).concat(all.filter((d) => d.current));
            let done = 0;
            for (const device of ordered) {
                if (disposed) {
                    return;
                }
                if (await revoke(device)) {
                    done += 1;
                }
            }
            if (done > 0) {
                Toast.Success(I18n.T("revokedAll", { count: done }));
            }
        });
    }

    function row(device) {
        const details = [I18n.T("seen", { when: ago(device.lastSeen) }), I18n.T("paired", { date: I18n.Date(device.created, "dateTime") })];
        if (device.address) {
            details.push(device.address);
        }
        const name = [ui.text(label(device), TITLE)];
        if (device.current) {
            name.push(ui.badge({ text: I18n.T("current"), variant: "success" }));
        }
        return ui.row({ key: `device-${device.id}`, w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [
            ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
                ui.row({ w: "full", align: "center", gap: 8 }, name),
                ui.text(details.join(" · "), DETAIL),
            ]),
            ui.button({
                key: `device-${device.id}-revoke`,
                text: I18n.T("revoke"),
                variant: "neutral",
                disabled: store.busy.has(device.id),
                onPress: () => confirmRevoke(device),
            }),
        ]);
    }

    function ruled(rows) {
        return rows.flatMap((row, i) => (i > 0 ? [ui.divider({ key: `rule-${i}` }), row] : [row]));
    }

    function body() {
        if (store.phase === "idle" || store.phase === "loading") {
            return ui.text(I18n.T("loading"), MUTED);
        }
        if (store.phase === "failed") {
            return ui.col({ key: "devices-failed", w: "full", gap: 16, align: "start" }, [
                ui.text(I18n.T("loadFailed", { error: store.error }), Object.assign({}, MUTED, { color: "status-danger" })),
                ui.button({ key: "devices-retry", text: I18n.T("retry"), variant: "neutral", onPress: () => task.spawn(load) }),
            ]);
        }
        const rows = store.devices.map(row);
        return ui.col({ key: "devices-list", w: "full", gap: 16 }, [
            ui.settingsList({ key: "devices-rows", catalog: true }, rows.length > 0 ? rows : [ui.row({ key: "devices-empty", w: "full", minH: 48, py: 14, gap: 16, align: "center" }, [ui.text(I18n.T("empty"), MUTED)])]),
            rows.length < 2 ? null : ui.row({ key: "devices-all", w: "full", justify: "end" }, [
                ui.button({ key: "devices-revoke-all", text: I18n.T("revokeAll"), variant: "ghost-muted", disabled: store.busy.size > 0, onPress: confirmRevokeAll }),
            ]),
        ]);
    }

    ctx.AddSettingsPage({
        id: "devices",
        icon: "monitor",
        title: I18n.T("title"),
        description: I18n.T("description"),
        entries: [{ id: "devices-list", title: I18n.T("title"), keywords: "devices paired pairing sessions revoke disconnect phone iphone appareils appairage déconnecter révoquer téléphone" }],
        render: (view) => {
            if (store.phase === "idle") {
                task.spawn(load);
            }
            return view.Memo("devices-page", `${changed.Version()}:${I18n.Locale().id}`, () =>
                ui.col({ key: "devices-page", w: "full", gap: 16 }, [
                    ui.row({ key: "devices-intro", w: "full", mt: -8, gap: 16, align: "start" }, [
                        ui.text(I18n.T("intro"), Object.assign({}, MUTED, { w: undefined, grow: 1, shrink: true, minW: 0 })),
                        ui.iconButton({ key: "devices-refresh", icon: "refresh", label: I18n.T("refresh"), help: I18n.T("refresh"), variant: "ghost-muted", disabled: store.phase === "loading", onPress: () => task.spawn(load) }),
                    ]),
                    body(),
                ]),
            );
        },
    });

    ctx.AddCommand({
        id: "devices.open",
        title: I18n.T("cmdOpen"),
        keywords: "devices paired revoke disconnect appareils appairés déconnecter",
        group: I18n.T("title"),
        run: () => {
            store.phase = "idle";
            Layout.OpenSettings("devices");
        },
    });
});
