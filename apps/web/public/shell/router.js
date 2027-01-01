// History API navigation with one guard for every in-app exit. Entries carry their position (`i`), so a
// refused Back or Forward is undone by moving by the same distance, without adding or losing entries.
// An entry without a position was not stamped here. If its address is the current one (a #fragment) it is a
// new entry ahead; otherwise it lies behind, at an unknown distance, and a refused move steps forward one
// entry at a time until it is back. Nothing is rewritten unless the operator goes there.
export function createRouter({ history, location, hasDraft, isBusy, confirmDiscard, discard, render }) {
    let index = history.state?.i ?? 0, returning = false;
    let here = location.pathname + location.search;
    history.replaceState({ i: index }, "", here);
    const leaves = (url) => url.split("?")[0] !== here.split("?")[0] && hasDraft();
    const arrive = (url) => { here = url; render(); };
    return {
        start: () => render(),
        /** `internal` is the app moving on its own after an action, while the page is still busy. */
        navigate(url, { internal = false, replace = false } = {}) {
            if (isBusy() && !internal)
                return false;
            if (leaves(url)) {
                if (!confirmDiscard())
                    return false;
                discard();
            }
            if (url === here)
                replace = true;
            if (!replace)
                index++;
            history[replace ? "replaceState" : "pushState"]({ i: index }, "", url);
            arrive(url);
            return true;
        },
        /** Record a change of query that the page has already applied. */
        setQuery(query) {
            here = `${here.split("?")[0]}?${query}`;
            history.pushState({ i: ++index }, "", here);
        },
        popstate(state) {
            if (returning) {
                if (state?.i === index)
                    returning = false;
                else
                    history.go(state?.i === undefined ? 1 : index - state.i); // still on the way back
                return;
            }
            const url = location.pathname + location.search;
            const unknown = state?.i === undefined;
            const to = unknown ? index + (url === here ? 1 : -1) : state.i;
            const busy = isBusy();
            if (busy || leaves(url)) {
                if (busy || !confirmDiscard()) {
                    if (to === index)
                        history.replaceState({ i: index }, "", here); // go(0) would reload
                    else {
                        returning = true;
                        history.go(index - to);
                    }
                    return;
                }
                discard();
            }
            index = to;
            if (unknown)
                history.replaceState({ i: index }, "", url);
            arrive(url);
        },
    };
}
