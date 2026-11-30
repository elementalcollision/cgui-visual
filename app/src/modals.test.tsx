import { describe, it, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BuildModal, SettingsModal, TrivyModal, DoctorModal, OnboardingModal, DetailModal, parseInspect, fuzzyScore, parseImageInspect } from './modals';
import { getTheme } from './theme';
import { containers } from './fixtures';
import { api } from './api';

const t = getTheme(true);

describe('TrivyModal', () => {
  it('lists every fixture finding when no filter is active', async () => {
    render(<TrivyModal t={t} image="alpine" onClose={() => {}} />);
    // Wait for the api fallback fixture to populate.
    await screen.findByText(/CVE-2024-21626/);
    // Twelve fixture findings — at least the two CRITICAL CVEs and several HIGHs.
    expect(screen.getByText('CVE-2024-21626')).toBeInTheDocument();
    expect(screen.getByText('CVE-2025-1138')).toBeInTheDocument();
    expect(screen.getByText('CVE-2024-3094')).toBeInTheDocument();
    expect(screen.getByText('CVE-2024-7264')).toBeInTheDocument();
  });

  it('filters by severity when a severity pill is clicked', async () => {
    const user = userEvent.setup();
    render(<TrivyModal t={t} image="alpine" onClose={() => {}} />);
    await screen.findByText(/CVE-2024-21626/);
    // Click the CRITICAL severity pill specifically. The drawer-enabled
    // rows also contain CRITICAL in their accessible name, so we anchor
    // on the count-suffixed pill ("CRITICAL 2") to disambiguate.
    const critPill = screen.getByRole('button', { name: /^CRITICAL\s+\d+$/i });
    await user.click(critPill);
    expect(screen.getByText('CVE-2024-21626')).toBeInTheDocument();
    expect(screen.getByText('CVE-2025-1138')).toBeInTheDocument();
    // A HIGH-only CVE should be hidden under the CRITICAL filter.
    expect(screen.queryByText('CVE-2024-3094')).not.toBeInTheDocument();
  });

  it('filters by free-text search', async () => {
    const user = userEvent.setup();
    render(<TrivyModal t={t} image="alpine" onClose={() => {}} />);
    await screen.findByText(/CVE-2024-21626/);
    const search = screen.getByPlaceholderText(/Search CVE/);
    await user.type(search, 'openssh');
    expect(screen.getByText('CVE-2024-6387')).toBeInTheDocument();
    expect(screen.queryByText('CVE-2024-21626')).not.toBeInTheDocument();
  });
});

describe('fuzzyScore (Cmd-K palette ranker)', () => {
  it('returns 0 for an empty query (no constraint)', () => {
    expect(fuzzyScore('anything', '')).toBe(0);
  });
  it('returns Infinity when the query is not a subsequence', () => {
    expect(fuzzyScore('alpine', 'xyz')).toBe(Infinity);
  });
  it('prefers tighter matches over scattered ones', () => {
    // "redis" tightly matches "redis-server"; "rds" still matches but with gaps.
    const tight = fuzzyScore('redis-server', 'redis');
    const loose = fuzzyScore('redis-server', 'rds');
    expect(tight).toBeLessThan(loose);
    expect(tight).toBeLessThan(Infinity);
    expect(loose).toBeLessThan(Infinity);
  });
  it('treats word-start matches as cheaper than mid-word ones', () => {
    // 'p' at the start of "postgres" should beat 'p' inside "compose-app".
    const start = fuzzyScore('postgres', 'p');
    const mid = fuzzyScore('compose-app', 'p');
    expect(start).toBeLessThanOrEqual(mid);
  });
});

describe('parseInspect (DetailModal projection)', () => {
  it('returns null for non-JSON input', () => {
    expect(parseInspect('Loading…')).toBeNull();
    expect(parseInspect('not json')).toBeNull();
  });

  it('extracts env / mounts / network / ports from a docker-style payload', () => {
    const payload = JSON.stringify({
      State: { Status: 'running', Health: { Status: 'healthy', FailingStreak: 0, Log: [{ ExitCode: 0, Output: 'ok' }] } },
      Config: { Env: ['FOO=bar', 'NOEQ', 'PATH=/usr/bin'] },
      Mounts: [
        { Source: '/host', Destination: '/in', Type: 'bind', RW: false },
        { Source: 'vol', Destination: '/data', Type: 'volume' },
      ],
      NetworkSettings: {
        Networks: { bridge: { IPAddress: '172.17.0.2', MacAddress: 'aa:bb' } },
        Ports: {
          '8080/tcp': [{ HostPort: '8080', HostIp: '0.0.0.0' }],
          '9090/tcp': null,
        },
      },
    });
    const p = parseInspect(payload)!;
    expect(p.env).toEqual([
      { key: 'FOO', value: 'bar' },
      { key: 'NOEQ', value: '' },
      { key: 'PATH', value: '/usr/bin' },
    ]);
    expect(p.mounts).toHaveLength(2);
    expect(p.mounts[0].readOnly).toBe(true);
    expect(p.mounts[1].readOnly).toBeUndefined();
    expect(p.network[0]).toEqual({ name: 'bridge', ip: '172.17.0.2', mac: 'aa:bb' });
    expect(p.ports.find(x => x.container === '8080/tcp')?.host).toBe('0.0.0.0:8080');
    expect(p.ports.find(x => x.container === '9090/tcp')?.host).toContain('exposed');
    expect(p.health?.status).toBe('healthy');
  });

  it('handles top-level inspect arrays (Apple `container inspect`)', () => {
    const payload = JSON.stringify([
      { Config: { Env: ['A=1'] }, NetworkSettings: { IPAddress: '10.0.0.5' } },
    ]);
    const p = parseInspect(payload)!;
    expect(p.env).toEqual([{ key: 'A', value: '1' }]);
    expect(p.network[0]).toEqual({ name: 'default', ip: '10.0.0.5', mac: undefined });
  });
});

describe('parseImageInspect (ImageInspectModal projection)', () => {
  it('returns null for non-JSON input', () => {
    expect(parseImageInspect('Loading…')).toBeNull();
  });

  it('walks history and aligns diff_ids to non-empty layers', () => {
    const payload = JSON.stringify({
      architecture: 'arm64',
      os: 'linux',
      rootfs: { diff_ids: ['sha256:aaa', 'sha256:bbb'] },
      history: [
        { created: '2024-01-01T00:00:00Z', created_by: '/bin/sh -c #(nop) FROM alpine', empty_layer: true },
        { created: '2024-01-02T00:00:00Z', created_by: '/bin/sh -c apk add curl' },
        { created: '2024-01-03T00:00:00Z', created_by: '/bin/sh -c #(nop) ENV KEY=v', empty_layer: true },
        { created: '2024-01-04T00:00:00Z', created_by: '/bin/sh -c make install' },
      ],
    });
    const p = parseImageInspect(payload)!;
    expect(p.layers).toHaveLength(4);
    expect(p.layers[0].emptyLayer).toBe(true);
    expect(p.layers[0].diffId).toBeUndefined();
    expect(p.layers[1].emptyLayer).toBeFalsy();
    expect(p.layers[1].diffId).toBe('sha256:aaa');
    expect(p.layers[2].emptyLayer).toBe(true);
    expect(p.layers[3].diffId).toBe('sha256:bbb');
    expect(p.architecture).toBe('arm64');
    expect(p.os).toBe('linux');
  });

  it('handles docker-style PascalCase shape', () => {
    const payload = JSON.stringify([{
      Architecture: 'amd64', Os: 'linux',
      RootFS: { DiffIDs: ['sha256:xyz'] },
      History: [
        { Created: '2024-06-01T00:00:00Z', CreatedBy: '/bin/sh -c apk add jq' },
      ],
    }]);
    const p = parseImageInspect(payload)!;
    expect(p.layers[0].createdBy).toMatch(/apk add jq/);
    expect(p.layers[0].diffId).toBe('sha256:xyz');
    expect(p.architecture).toBe('amd64');
  });
});

describe('DetailModal — Reclaim space action', () => {
  it('shows a Reclaim space button for a running container and calls the API', async () => {
    const user = userEvent.setup();
    const spy = vi.spyOn(api, 'cleanContainers').mockResolvedValue(undefined);
    const running = containers.find(c => c.status === 'running')!;
    render(<DetailModal item={running} t={t} onClose={() => {}} onExec={() => {}} />);
    const btn = screen.getByRole('button', { name: /Reclaim space/ });
    await user.click(btn);
    expect(spy).toHaveBeenCalledWith([running.id]);
  });

  it('hides the Reclaim space button for a stopped container', async () => {
    const stopped = containers.find(c => c.status !== 'running')!;
    render(<DetailModal item={stopped} t={t} onClose={() => {}} onExec={() => {}} />);
    expect(screen.queryByRole('button', { name: /Reclaim space/ })).not.toBeInTheDocument();
  });
});

describe('DetailModal — long container ids', () => {
  const longId = 'd5d88c0b-3037-4d11-bac4-4ed8d55c4461';
  const mk = (status: 'running' | 'exited') => ({
    ...containers[0], id: longId, shortId: 'd5d88c0b', name: 'unnamed', status,
  });

  it('displays the short id but calls the API with the full id', async () => {
    const user = userEvent.setup();
    const restart = vi.spyOn(api, 'restartContainer').mockResolvedValue(undefined);
    const stop = vi.spyOn(api, 'stopContainer').mockResolvedValue(undefined);
    const inspect = vi.spyOn(api, 'inspectContainer').mockResolvedValue('{}');
    render(<DetailModal item={mk('running')} t={t} onClose={() => {}} onExec={() => {}} />);
    expect(screen.getByText(/d5d88c0b ·/)).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(longId))).not.toBeInTheDocument();
    expect(inspect).toHaveBeenCalledWith(longId);
    await user.click(screen.getByRole('button', { name: 'Restart' }));
    expect(restart).toHaveBeenCalledWith(longId);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(stop).toHaveBeenCalledWith(longId);
  });

  it('starts a stopped container by full id', async () => {
    const user = userEvent.setup();
    const start = vi.spyOn(api, 'startContainer').mockResolvedValue(undefined);
    render(<DetailModal item={mk('exited')} t={t} onClose={() => {}} onExec={() => {}} />);
    await user.click(screen.getByRole('button', { name: 'Start' }));
    expect(start).toHaveBeenCalledWith(longId);
  });
});

describe('DoctorModal', () => {
  it('renders the fixture summary line', async () => {
    render(<DoctorModal t={t} onClose={() => {}} />);
    await screen.findByText(/active profile/);
    // 6 ok + 2 warn + 0 fail in fixtures
    expect(screen.getByText(/6 passed · 2 warnings · 0 failures/)).toBeInTheDocument();
  });
});

describe('OnboardingModal', () => {
  it('renders both install paths with Apple as the primary CTA', () => {
    render(<OnboardingModal t={t} onAvailable={() => {}} onDismiss={() => {}} />);
    expect(screen.getByText(/CLI not detected/i)).toBeInTheDocument();
    // Apple's signed installer is the prominent action.
    expect(screen.getByRole('button', { name: /Download from apple\/container releases/i })).toBeInTheDocument();
    // Homebrew alternative is present but secondary.
    expect(screen.getByText(/brew install container/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Copy$/ })).toBeInTheDocument();
  });

  it('Copy button writes the brew command to the clipboard', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText }, writable: true, configurable: true,
    });
    render(<OnboardingModal t={t} onAvailable={() => {}} onDismiss={() => {}} />);
    await user.click(screen.getByRole('button', { name: /^Copy$/ }));
    expect(writeText).toHaveBeenCalledWith('brew install container');
    // The button label flips to confirm the copy.
    expect(await screen.findByText(/✓ Copied/)).toBeInTheDocument();
  });

  it('Continue with sample data calls onDismiss', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(<OnboardingModal t={t} onAvailable={() => {}} onDismiss={onDismiss} />);
    await user.click(screen.getByRole('button', { name: /Continue with sample data/i }));
    expect(onDismiss).toHaveBeenCalled();
  });

  it('Re-check fires onAvailable when the runtime is available', async () => {
    const user = userEvent.setup();
    const onAvailable = vi.fn();
    // Browser-dev mode: api.runtimeAvailable falls back to true, so the
    // re-check path resolves to "available" without needing to mock invoke.
    render(<OnboardingModal t={t} onAvailable={onAvailable} onDismiss={() => {}} />);
    await user.click(screen.getByRole('button', { name: /Re-check/i }));
    // findBy waits for the async setState after api.runtimeAvailable resolves.
    await screen.findByRole('button', { name: /Re-check/i });
    expect(onAvailable).toHaveBeenCalled();
  });
});

describe('SettingsModal runtime', () => {
  it('no longer offers a runtime selector (Apple container only)', () => {
    render(
      <SettingsModal
        t={t} onClose={() => {}}
        dark setDark={() => {}}
        menubarMode={false} setMenubarMode={() => {}}
        globalHotkey="" setGlobalHotkey={() => {}}
        notifyOnExit setNotifyOnExit={() => {}}
        backgroundLogs setBackgroundLogs={() => {}}
      />,
    );
    expect(screen.queryByText(/Runtime profile/i)).toBeNull();
    expect(screen.queryByText(/docker|podman/i)).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});

describe('SettingsModal menu-bar toggle', () => {
  function renderSettings(menubarMode: boolean, setMenubarMode: (b: boolean) => void) {
    render(
      <SettingsModal
        t={t} onClose={() => {}}
        dark setDark={() => {}}
        menubarMode={menubarMode} setMenubarMode={setMenubarMode}
        globalHotkey="" setGlobalHotkey={() => {}}
        notifyOnExit setNotifyOnExit={() => {}}
        backgroundLogs setBackgroundLogs={() => {}}
      />,
    );
    return screen.getByRole('switch', { name: /menu-bar mode/i });
  }

  it('describes hide-on-close and quit-when-off behaviour', () => {
    renderSettings(false, () => {});
    expect(screen.getByText(/hides it instead of quitting/i)).toBeInTheDocument();
    expect(screen.getByText(/When off, closing the window quits Quayside/i)).toBeInTheDocument();
    expect(screen.getByText(/open Quayside again from Spotlight or Finder/i)).toBeInTheDocument();
  });

  it('toggling calls setMenubarMode with the inverted value', async () => {
    const user = userEvent.setup();
    const setMenubarMode = vi.fn();
    const toggle = renderSettings(false, setMenubarMode);
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    await user.click(toggle);
    expect(setMenubarMode).toHaveBeenCalledWith(true);
  });
});

describe('SettingsModal background log capture toggle', () => {
  function renderLogs(backgroundLogs: boolean, setBackgroundLogs: (b: boolean) => void) {
    render(
      <SettingsModal
        t={t} onClose={() => {}}
        dark setDark={() => {}}
        menubarMode={false} setMenubarMode={() => {}}
        globalHotkey="" setGlobalHotkey={() => {}}
        notifyOnExit setNotifyOnExit={() => {}}
        backgroundLogs={backgroundLogs} setBackgroundLogs={setBackgroundLogs}
      />,
    );
    return screen.getByRole('switch', { name: /save container logs in the background/i });
  }

  it('is a labelled switch that reflects the pref and explains the cost', () => {
    const toggle = renderLogs(true, () => {});
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText(/one container logs process per running container/i)).toBeInTheDocument();
    expect(screen.getByText(/stores it locally for 7 days/i)).toBeInTheDocument();
  });

  it('toggling calls setBackgroundLogs with the inverted value', async () => {
    const user = userEvent.setup();
    const set = vi.fn();
    await user.click(renderLogs(true, set));
    expect(set).toHaveBeenCalledWith(false);
  });
});

describe('BuildModal when services are stopped (container >= 1.6)', () => {
  it('shows Start services instead of a bare failure on the plugin-unavailable error', async () => {
    const user = userEvent.setup();
    let emitLine: (l: string) => void = () => {};
    let emitDone: (ok: boolean) => void = () => {};
    vi.spyOn(api, 'onBuildLine').mockImplementation(async cb => { emitLine = cb; return () => {}; });
    vi.spyOn(api, 'onBuildDone').mockImplementation(async cb => { emitDone = cb; return () => {}; });
    vi.spyOn(api, 'startBuild').mockResolvedValue(undefined);
    const start = vi.spyOn(api, 'systemStart').mockResolvedValue(undefined);
    render(<BuildModal t={t} onClose={() => {}} />);

    await user.type(screen.getByPlaceholderText('/path/to/project'), '/tmp/proj');
    await user.type(screen.getByPlaceholderText('myapp:latest'), 'app:1');
    await user.click(screen.getByRole('button', { name: 'Build' }));
    expect(screen.queryByRole('button', { name: /Start services/ })).not.toBeInTheDocument();

    await act(async () => {
      emitLine('Error: Plugins are unavailable. Start the container system services and retry:');
      emitDone(false);
    });
    await user.click(await screen.findByRole('button', { name: /Start services/ }));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('does not offer Start services for an ordinary build failure', async () => {
    const user = userEvent.setup();
    let emitDone: (ok: boolean) => void = () => {};
    vi.spyOn(api, 'onBuildLine').mockImplementation(async () => () => {});
    vi.spyOn(api, 'onBuildDone').mockImplementation(async cb => { emitDone = cb; return () => {}; });
    vi.spyOn(api, 'startBuild').mockResolvedValue(undefined);
    render(<BuildModal t={t} onClose={() => {}} />);
    await user.type(screen.getByPlaceholderText('/path/to/project'), '/tmp/proj');
    await user.type(screen.getByPlaceholderText('myapp:latest'), 'app:1');
    await user.click(screen.getByRole('button', { name: 'Build' }));
    await act(async () => { emitDone(false); });
    expect(await screen.findByText('Build failed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Start services/ })).not.toBeInTheDocument();
  });
});
