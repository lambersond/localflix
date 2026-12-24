"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { CastApiError, fetchDevices, type TvDevice } from "./api";

interface TvPickerProps {
  /** Rejects with a CastApiError when the TV can't be used. */
  onPick: (deviceId: string, replace: boolean) => Promise<void>;
  onClose: () => void;
  /** The browser's own casting, when it has some (AirPlay on Apple devices). */
  browserOption: { label: string; onSelect: () => void } | null;
}

const ROW_CLASS =
  "flex w-full cursor-pointer items-center gap-3 rounded-lg bg-white/5 px-4 py-3 text-left text-base transition hover:bg-white/10 disabled:cursor-default disabled:opacity-50";
const LINK_CLASS =
  "cursor-pointer text-sm text-muted underline underline-offset-4 hover:text-foreground disabled:cursor-default disabled:opacity-50";

/** "Choose a TV" sheet, listing the Chromecasts the server can see. */
export default function TvPicker({ onPick, onClose, browserOption }: Readonly<TvPickerProps>) {
  const [devices, setDevices] = useState<TvDevice[] | null>(null);
  const [needsAddress, setNeedsAddress] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [connectingTo, setConnectingTo] = useState<string | null>(null);
  /** A TV that's in use, waiting for the user to say whether to take over. */
  const [confirm, setConfirm] = useState<{ device: TvDevice; message: string } | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);

  const search = useCallback((refresh: boolean) => {
    return fetchDevices(refresh).then(
      (result) => {
        setDevices(result.devices);
        setNeedsAddress(result.needsAddress);
      },
      (err: Error) => {
        setDevices([]);
        setError(err.message);
      },
    );
  }, []);

  useEffect(() => {
    dialogRef.current?.showModal();
    void search(false);
  }, [search]);

  async function pick(device: TvDevice, replace: boolean) {
    setConnectingTo(device.id);
    setConfirm(null);
    setError(null);
    try {
      await onPick(device.id, replace);
      onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Something went wrong.";
      if (err instanceof CastApiError && err.busy) setConfirm({ device, message });
      else setError(message);
      setConnectingTo(null);
    }
  }

  const searching = devices === null;
  // Once a TV is being contacted, closing wouldn't stop it, and any problem
  // would go unseen. It rarely takes more than a few seconds.
  const connecting = connectingTo !== null;

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      // Clicks on the backdrop land on the dialog element itself.
      onClick={(event) => {
        if (event.target === event.currentTarget && !connecting) onClose();
      }}
      onCancel={(event) => {
        if (connecting) event.preventDefault();
      }}
      // The player has its own keyboard shortcuts underneath.
      onKeyDown={(event) => event.stopPropagation()}
      aria-labelledby="tv-picker-title"
      className="mx-auto mb-0 mt-auto w-full max-w-md rounded-t-2xl bg-surface p-0 text-foreground backdrop:bg-black/60 sm:mb-auto sm:rounded-2xl"
    >
      <div className="flex flex-col gap-4 p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="flex items-center justify-between">
          <h2 id="tv-picker-title" className="text-lg font-semibold">
            Choose a TV
          </h2>
          <button
            type="button"
            disabled={connecting}
            onClick={onClose}
            aria-label="Close"
            className="-m-2 cursor-pointer p-2 text-muted hover:text-foreground disabled:cursor-default disabled:opacity-40"
          >
            ✕
          </button>
        </div>

        {confirm ? (
          <div className="flex flex-col gap-4">
            <p>{confirm.message} Play this instead?</p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => void pick(confirm.device, true)}
                className="cursor-pointer rounded bg-foreground px-4 py-2 font-semibold text-background hover:bg-foreground/80"
              >
                Play this instead
              </button>
              <button
                type="button"
                onClick={() => setConfirm(null)}
                className="cursor-pointer rounded px-4 py-2 ring-1 ring-white/20 hover:bg-white/5"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            {searching && (
              <p className="py-3 text-muted" role="status">
                Looking for TVs on your network…
              </p>
            )}

            {devices && devices.length > 0 && (
              <ul className="flex flex-col gap-2">
                {devices.map((device) => (
                  <li key={device.id}>
                    <button
                      type="button"
                      disabled={connecting}
                      onClick={() => void pick(device, false)}
                      className={ROW_CLASS}
                    >
                      <span aria-hidden>📺</span>
                      <span className="min-w-0 flex-1 truncate">{device.name}</span>
                      {connectingTo === device.id && (
                        <span className="text-sm text-muted">Connecting…</span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}

            {needsAddress ? (
              <p className="text-sm text-muted">
                TVs can&rsquo;t load video from this address. Open LocalFlix by the server&rsquo;s IP
                address (like http://192.168.1.50:3000), or set <code>CAST_BASE_URL</code> to it on
                the server.
              </p>
            ) : (
              devices?.length === 0 &&
              !error && (
                <p className="text-sm text-muted">
                  No Chromecasts found. Check that the TV is on and on the same network as the
                  LocalFlix server, not a guest network.
                </p>
              )
            )}

            {error && <p className="text-sm text-yellow-300">{error}</p>}

            {browserOption && (
              <button
                type="button"
                disabled={connecting}
                // Must run straight from the tap: Safari ignores it otherwise.
                onClick={() => {
                  browserOption.onSelect();
                  onClose();
                }}
                className={ROW_CLASS}
              >
                <span aria-hidden>📡</span> {browserOption.label}
              </button>
            )}

            {!searching && !needsAddress && (
              <button
                type="button"
                disabled={connecting}
                onClick={() => {
                  setDevices(null);
                  setError(null);
                  void search(true);
                }}
                className={`self-start ${LINK_CLASS}`}
              >
                Search again
              </button>
            )}
          </>
        )}
      </div>
    </dialog>
  );
}
