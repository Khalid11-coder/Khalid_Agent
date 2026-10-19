import { FolderOpen, FolderPlus, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useT } from '../i18n';
import { api, refreshProjects, selectProject, toast, useApp } from '../store';
import { Button, Field, Input, Modal, Spinner } from './ui';

// Same rules as the core check, so the user sees problems while typing.
const INVALID = /[<>:"/\\|?*]/;

/** Create a new folder and open it as a project. */
export function NewProjectDialog() {
  const t = useT();
  const [name, setName] = useState('');
  const [parent, setParent] = useState('');
  const [git, setGit] = useState(true);
  const [instructions, setInstructions] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [markers, setMarkers] = useState<string[]>([]);
  const close = () => useApp.setState({ newProjectOpen: false });

  useEffect(() => {
    void api.call('projects.defaultParent').then(setParent);
  }, []);

  // The location itself already holds a project: "New project" would bury a new empty folder inside it.
  useEffect(() => {
    if (!parent.trim()) return setMarkers([]);
    const timer = setTimeout(() => void api.call('projects.markers', parent).then(setMarkers, () => setMarkers([])), 250);
    return () => clearTimeout(timer);
  }, [parent]);

  const openParent = async () => {
    try {
      const project = await api.call('projects.open', parent);
      await refreshProjects();
      await selectProject(project.id);
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const trimmed = name.trim();
  const invalid = trimmed && (INVALID.test(trimmed) || /[. ]$/.test(trimmed)) ? t('projectNameInvalid') : null;
  const sep = parent.includes('\\') ? '\\' : '/';
  const preview = trimmed && parent ? `${parent.replace(/[\\/]+$/, '')}${sep}${trimmed}` : '';

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const project = await api.call('projects.create', parent, trimmed, { git, instructions });
      await refreshProjects();
      await selectProject(project.id);
      for (const w of project.warnings) toast(w, 'error');
      close();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t('newProject')}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" onClick={() => void create()} disabled={!trimmed || !parent || Boolean(invalid) || busy}>
            {busy ? <Spinner /> : <FolderPlus size={15} />}
            {t('create')}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (trimmed && parent && !invalid) void create();
        }}
      >
        <Field label={t('projectName')} hint={invalid ?? undefined}>
          <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="my-app" dir="auto" />
        </Field>
        <Field label={t('location')}>
          <div className="flex gap-2">
            <Input value={parent} onChange={(e) => setParent(e.target.value)} dir="ltr" className="flex-1 font-mono text-[12.5px]" />
            <Button
              onClick={() =>
                void api.call('app.pickFolder').then((p) => {
                  if (p) setParent(p);
                })
              }
            >
              {t('browse')}
            </Button>
          </div>
        </Field>
        {preview && <p className="ltr-block truncate rounded-lg bg-panel2 px-3 py-2 font-mono text-[12px] text-muted">{preview}</p>}
        {markers.length > 0 && (
          <div className="space-y-2 rounded-lg border border-warn/30 bg-warn/8 px-3 py-2.5 text-[13px]">
            <p className="flex items-start gap-2 text-warn">
              <TriangleAlert size={15} className="mt-0.5 shrink-0" />
              <span>{t('existingProjectHere')}</span>
            </p>
            <p className="ltr-block truncate font-mono text-[11.5px] text-muted">{markers.join('  ·  ')}</p>
            <Button onClick={() => void openParent()}>
              <FolderOpen size={14} />
              {t('openThisFolder')}
            </Button>
          </div>
        )}
        <label className="flex items-center gap-2 text-[13.5px]">
          <input type="checkbox" checked={git} onChange={(e) => setGit(e.target.checked)} />
          {t('initGit')}
        </label>
        <label className="flex items-center gap-2 text-[13.5px]">
          <input type="checkbox" checked={instructions} onChange={(e) => setInstructions(e.target.checked)} />
          {t('createAgentsMd')}
        </label>
        {error && (
          <p className="rounded-lg border border-bad/30 bg-bad/8 px-3 py-2 text-[13px] text-bad" dir="auto">
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
