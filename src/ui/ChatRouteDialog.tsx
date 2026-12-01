import { useEffect, useRef, useState } from "react";
import type { Connection } from "../electron/ipc";
import type { WorkRoute } from "../electron/workTypes";
import { Sheet } from "./productPanels";

interface Props {
  connections: Connection[];
  initialConnection: string;
  initialModel: string;
  previous: WorkRoute | null;
  onApply: (route: WorkRoute) => Promise<void>;
  onClose: () => void;
}

function available(connection: Connection) {
  return connection.health !== "unavailable" && !connection.needsCredential && connection.models.length > 0;
}

export function ChatRouteDialog({ connections, initialConnection, initialModel, previous, onApply, onClose }: Props) {
  const initial = connections.find(item => item.id === initialConnection) ?? connections.find(available);
  const [connectionId, setConnectionId] = useState(initial?.id ?? "");
  const [modelId, setModelId] = useState(initial?.models.some(item => item.id === initialModel)
    ? initialModel : initial?.models[0]?.id ?? "");
  const [route, setRoute] = useState<WorkRoute>();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const submitting = useRef(false);
  const connection = connections.find(item => item.id === connectionId);
  const eligible = !!connection && available(connection) && connection.models.some(item => item.id === modelId);
  const preview = eligible && route?.connectionId === connectionId && route.modelId === modelId ? route : undefined;

  useEffect(() => {
    let current = true;
    setRoute(undefined);
    setError("");
    if (eligible) void window.browserChat.previewWorkRoute(connectionId, modelId)
      .then(value => { if (current) setRoute(value); })
      .catch(problem => { if (current) setError(problem.message); });
    return () => { current = false; };
  }, [connection, connectionId, modelId, eligible]);

  async function apply() {
    if (!preview || submitting.current) return;
    submitting.current = true;
    setSaving(true);
    setError("");
    try {
      await onApply(preview);
      onClose();
    } catch (problem) {
      setError((problem as Error).message);
    } finally {
      submitting.current = false;
      setSaving(false);
    }
  }

  return <Sheet title="Change model" onClose={() => { if (!submitting.current) onClose(); }}>
    {previous && <p>Current model: <strong>{previous.modelId}</strong><br />
      <span className="work-endpoint">{previous.destination}</span></p>}
    <label>Answer connection
      <select aria-label="Answer connection" value={connectionId} disabled={saving}
        onChange={event => {
          if (event.target.value === connectionId) return;
          const selected = connections.find(item => item.id === event.target.value);
          setRoute(undefined);
          setConnectionId(selected?.id ?? "");
          setModelId(selected?.models[0]?.id ?? "");
        }}>
        {!connections.length && <option value="">No connections</option>}
        {connections.map(item => <option key={item.id} value={item.id} disabled={!available(item)}>
          {item.name}{available(item) ? "" : " (unavailable)"}
        </option>)}
      </select>
    </label>
    <label>Answer model
      <select aria-label="Answer model" value={modelId} disabled={saving || !connection || !available(connection)}
        onChange={event => {
          if (event.target.value === modelId) return;
          setRoute(undefined);
          setModelId(event.target.value);
        }}>
        {connection?.models.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
      </select>
    </label>
    {error && <p role="alert">{error}</p>}
    {preview ? <>
      <p>Future messages will send this branch’s transcript to <strong>{preview.modelId}</strong> at
        {" "}<span className="work-endpoint">{preview.destination}</span> using {preview.protocol}.
        {" "}Account and route pin: <code title={preview.accountGeneration}>{preview.accountGeneration.slice(0, 12)}</code>.</p>
      <p>A turn already running will finish on its original model.</p>
    </> : !error && <p role="status">{eligible ? "Checking the selected route…" : "Choose an available connection and model."}</p>}
    <button className="primary" disabled={!preview || saving} onClick={() => void apply()}>
      {saving ? "Saving…" : "Use this model"}
    </button>
  </Sheet>;
}
