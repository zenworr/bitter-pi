/**
 * Model resolution: exact provider pins or unambiguous shorthand.
 */
/**
 * Both display forms of a model. The short one goes on tight rows (the widget,
 * the Agent tool result), the canonical one where there is room to disambiguate
 * two providers serving a similarly-named model (the conversation viewer).
 *
 * One function, because `index.ts` labels the model it resolved before the run
 * and `agent-manager.ts` relabels it from the live session afterwards — the two
 * must agree or the label would visibly change the moment the session starts.
 */
export function describeModel(model) {
    return {
        modelName: (model.name ?? model.id).replace(/^Claude\s+/i, "").toLowerCase(),
        modelId: `${model.provider}/${model.id}`,
    };
}
/** A provider-qualified pin never resolves through another provider. */
export function resolveModel(input, registry) {
    const query = input.trim();
    const unavailable = `Model not found: "${input}".`;
    if (!query)
        return unavailable;
    const slash = query.indexOf("/");
    const available = registry.getAvailable?.();
    if (slash >= 0) {
        const provider = query.slice(0, slash);
        const id = query.slice(slash + 1);
        if (!provider || !id || (available && !available.some(m => m.provider === provider && m.id === id)))
            return unavailable;
        return registry.find(provider, id) ?? unavailable;
    }
    const all = available ?? registry.getAll?.() ?? [];
    const key = query.toLowerCase();
    const exact = all.filter(m => m.id.toLowerCase() === key);
    const matches = exact.length ? exact : all.filter(m => m.id.toLowerCase().includes(key) || m.name?.toLowerCase().includes(key));
    if (!matches.length)
        return unavailable;
    if (matches.length > 1) {
        const names = matches.map(m => `${m.provider}/${m.id}`).sort();
        return `Ambiguous model "${input}": ${names.join(", ")}.`;
    }
    return registry.find(matches[0].provider, matches[0].id) ?? unavailable;
}
