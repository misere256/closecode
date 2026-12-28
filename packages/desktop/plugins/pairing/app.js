// The Pairing plugin's app half (Desktop's `main.ts`): once per process. Remote access is a
// setting of the background service, so it changes through `opencode service` as `opencode
// pair --remote` changes it, one command at a time (`service.js`). Windows reach it through the
// `pairing` contract: a request returns a call id, and its outcome lands in `results` under it.
// CloseCode (see FORK.md): keeping the screen on is the app's own choice, in Preferences.

const plugin = require("@opencode/plugin");
const service = require("./service");

const RESULTS_KEPT = 64;

module.exports = plugin.defineApp((ctx) => {
    const Process = ctx.GetService("Process");
    const Contracts = ctx.GetService("Contracts");
    const Console = ctx.GetService("Console");

    const state = service.create();
    const results = {};
    const order = [];
    let calls = 0;
    let provided = null;

    function publish() {
        const active = state.active;
        const restarting = active != null && (active.step === "setting" || active.step === "starting");
        provided = Contracts.Provide("pairing", {
            remote: typeof state.remote === "boolean" ? state.remote : null,
            restarting,
            enabling: restarting && active.request.enabled === true,
            restartEpoch: state.restartEpoch ?? 0,
            results,
            request: (kind, payload) => request(kind, payload),
        });
    }

    function finish(call, value, err) {
        const key = String(call);
        results[key] = { value, error: err };
        order.push(key);
        while (order.length > RESULTS_KEPT) {
            const oldest = order.shift();
            if (oldest != null) {
                delete results[oldest];
            }
        }
    }

    function run(effect) {
        if (effect.type === "resolve") {
            finish(effect.call, effect.value ?? null, null);
        } else if (effect.type === "reject") {
            finish(effect.call, null, effect.message);
        } else {
            const attempt = effect.attempt;
            const args = effect.args;
            task.spawn(async () => {
                const all = ["service", ...args];
                // The desktop host resolves bare "opencode" to the bundled/staged CLI and its service
                // environment, matching Desktop's `ctx.cli` (`packages/gui-plugins/src/pairing/main.ts:76-81`).
                const out = await Process.RunAsync({ program: "opencode", args: all, timeout: effect.timeout });
                if (out.ok) {
                    dispatch({ type: "succeeded", attempt, stdout: (out.stdout || "").trim() });
                    return;
                }
                const message = out.error || (out.timedOut ? "timed out" : `exit code ${out.code}`);
                Console.Error(
                    `[pairing] service command failed: ${args.join(" ")}: ${message} ${(out.stderr || "").trim()}`
                );
                dispatch({ type: "failed", attempt, message });
            });
        }
    }

    const queue = [];
    let draining = false;
    function dispatch(event) {
        queue.push(event);
        if (draining) {
            return;
        }
        draining = true;
        try {
            while (queue.length > 0) {
                for (const effect of service.step(state, queue.shift())) {
                    run(effect);
                }
            }
        } finally {
            draining = false;
        }
        publish();
    }

    // `remote` reads the setting; `setRemote` turns it on or off (`{enabled, restart}`).
    function request(kind, payload) {
        calls += 1;
        const call = calls;
        if (kind === "remote") {
            dispatch({ type: "requested", call, request: { kind: "get-remote" } });
        } else if (kind === "setRemote") {
            dispatch({
                type: "requested",
                call,
                request: {
                    kind: "set-remote",
                    enabled: payload.enabled === true,
                    restart: payload.restart === true,
                },
            });
        } else {
            finish(call, null, `unknown request ${kind}`);
            publish();
        }
        return call;
    }

    publish();

    ctx.Disposing.Connect(() => {
        dispatch({ type: "disposed" });
        if (provided) {
            provided.Withdraw();
        }
    });
});
