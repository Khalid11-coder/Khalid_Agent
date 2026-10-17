import { FolderPlus, Plug } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { ChatView } from './components/ChatView';
import { NewProjectDialog } from './components/NewProject';
import { Settings } from './components/Settings';
import { Sidebar } from './components/Sidebar';
import { Button, Spinner, cx } from './components/ui';
import { useT } from './i18n';
import { boot, openFolder, subscribe, useApp } from './store';
import logo from './assets/logo.png';

function useDocumentSettings() {
  const { language, theme } = useApp((s) => s.ui);
  useEffect(() => {
    const html = document.documentElement;
    html.lang = language;
    html.dir = language === 'ar' ? 'rtl' : 'ltr';
  }, [language]);
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && media.matches));
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme]);
}

function Centered({ icon, title, body, action }: { icon: ReactNode; title: string; body: string; action: ReactNode }) {
  const badge = typeof icon === 'string' ? <img src={icon} alt="" className="mb-1 size-24" draggable={false} /> : null;
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
      {badge ?? <div className="mb-1 flex size-14 items-center justify-center rounded-2xl bg-accent-soft text-accent">{icon}</div>}
      <h1 className="text-[21px] font-semibold">{title}</h1>
      <p className="max-w-md leading-7 text-muted">{body}</p>
      <div className="mt-2">{action}</div>
    </div>
  );
}

function Toasts() {
  const toasts = useApp((s) => s.toasts);
  return (
    <div className="pointer-events-none fixed bottom-5 start-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2 rtl:translate-x-1/2">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cx(
            'pointer-events-auto max-w-lg rounded-xl border px-4 py-2.5 text-[13px] shadow-lg',
            t.kind === 'error' ? 'border-bad/40 bg-panel text-bad' : 'border-line bg-panel text-fg',
          )}
          dir="auto"
        >
          {t.text}
        </div>
      ))}
    </div>
  );
}

export function App() {
  const t = useT();
  const ready = useApp((s) => s.ready);
  const providers = useApp((s) => s.providers);
  const detail = useApp((s) => s.detail);
  const projects = useApp((s) => s.projects);
  const settingsTab = useApp((s) => s.settingsTab);
  const newProjectOpen = useApp((s) => s.newProjectOpen);
  useDocumentSettings();

  useEffect(() => {
    const off = subscribe();
    void boot();
    return off;
  }, []);

  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center text-muted">
        <Spinner size={20} />
      </div>
    );
  }

  let main: ReactNode;
  if (providers.length === 0) {
    main = (
      <Centered
        icon={logo}
        title={t('welcomeTitle')}
        body={t('welcomeBody')}
        action={
          <Button variant="primary" onClick={() => useApp.setState({ settingsTab: 'providers' })}>
            <Plug size={15} />
            {t('addProvider')}
          </Button>
        }
      />
    );
  } else if (!detail) {
    main = (
      <Centered
        icon={<FolderPlus size={24} />}
        title={t('pickProjectTitle')}
        body={t('pickProjectBody')}
        action={
          <div className="flex gap-2">
            <Button variant="primary" onClick={() => useApp.setState({ newProjectOpen: true })}>
              <FolderPlus size={15} />
              {t('newProject')}
            </Button>
            <Button onClick={() => void openFolder()}>{t('openFolder')}</Button>
          </div>
        }
      />
    );
  } else {
    main = <ChatView key={detail.session.id} />;
  }

  return (
    <div className="flex h-full overflow-hidden">
      {(projects.length > 0 || providers.length > 0) && <Sidebar />}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">{main}</main>
      {settingsTab && <Settings tab={settingsTab} />}
      {newProjectOpen && <NewProjectDialog />}
      <Toasts />
    </div>
  );
}
