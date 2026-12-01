import { useEffect, useRef, useState } from "react";
import type { ChatAccessView } from "../electron/ipc";
import { Sheet } from "./productPanels";

interface AccessProps { id: string; branchId?: string; onClose: () => void }

export function ChatAccessPanel(props: AccessProps) {
  return <BranchAccess key={JSON.stringify([props.id, props.branchId])} {...props} />;
}

function BranchAccess({ id, branchId, onClose }: AccessProps) {
  const [view, setView] = useState<ChatAccessView>();
  const [selected, setSelected] = useState<string[]>([]);
  const [urls, setUrls] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const mounted = useRef(false);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    window.browserChat.getChatAccess(id, branchId).then(result => {
      if (!active) return;
      setView(result);
      setSelected(result.operations.filter(item => item.allowed).map(item => item.key));
      setUrls(result.destinations.join("\n"));
    }).catch(problem => { if (active) setError(problem.message); });
    return () => { active = false; mounted.current = false; };
  }, [id, branchId]);

  async function save() {
    setSaving(true);
    setError("");
    try {
      const destinations = urls.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      await window.browserChat.setChatAccess(id, selected, destinations, branchId);
      if (mounted.current) onClose();
    } catch (problem) {
      setError((problem as Error).message);
      setSaving(false);
    }
  }

  return <Sheet title="Chat access" onClose={onClose}>
    {error && <p role="alert">{error}</p>}
    {view && <>
      <p>Choose which operations this {branchId ? "branch" : "chat"} may use with the configured accounts. You can enable an operation once Browser Chat can check its inputs and destination.</p>
      {view.operations.map(item => <label key={item.key} className="server-card">
        <input type="checkbox" disabled={!!item.unavailableReason} checked={selected.includes(item.key)}
          onChange={event => setSelected(previous => event.target.checked
            ? [...previous, item.key] : previous.filter(key => key !== item.key))} />
        <strong>{item.label}</strong> · {item.destination}
        <small>{item.description}</small>
        {item.unavailableReason && <small>{item.unavailableReason}</small>}
      </label>)}
      <label>Allowed URLs for web reads and downloads
        <textarea aria-label="Allowed URLs" rows={3} placeholder="One exact URL per line"
          value={urls} onChange={event => setUrls(event.target.value)} />
      </label>
      <p>For built-in Tavily search, allow Web search and its configured search connector or the URL https://api.tavily.com/search.</p>
      <h3>Files in this chat</h3>
      {view.files.length ? <ul>{view.files.map(file => <li key={file}>{file}</li>)}</ul> : <p>No files attached.</p>}
      <button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save chat access"}</button>
    </>}
  </Sheet>;
}
