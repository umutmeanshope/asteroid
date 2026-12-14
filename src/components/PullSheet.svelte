<script lang="ts">
  import { documentDir } from "@tauri-apps/api/path";
  import { open as openDialog } from "@tauri-apps/plugin-dialog";
  import { message } from "../lib/api";
  import { app } from "../lib/state.svelte";
  import DriveBrowser from "./DriveBrowser.svelte";
  import Icon from "./Icon.svelte";
  import RepoPicker from "./RepoPicker.svelte";
  import Sheet from "./Sheet.svelte";

  let { provider }: { provider: "drive" | "github" } = $props();

  const git = $derived(provider === "github");
  const service = $derived(git ? "GitHub" : "Google Drive");
  let busy = $state(false);

  async function pull(name: string, download: (dest: string) => Promise<void>) {
    const dest = await openDialog({
      directory: true,
      title: `Choose where to save “${name}”`,
      defaultPath: await documentDir().catch(() => undefined),
    });
    if (typeof dest !== "string") return;
    busy = true;
    try {
      await download(dest);
      app.modal = null;
      app.toast(`Downloaded “${name}”`, "success");
    } catch (e) {
      app.toast(message(e), "error");
    } finally {
      busy = false;
    }
  }

  const action = (name: string) => (busy ? "Downloading…" : `Download “${name}”`);
</script>

<Sheet label="Open vault from {service}" placement="center" width={560} onclose={() => !busy && (app.modal = null)}>
  <div class="pull">
    <header>
      <span class="badge" class:git><Icon name={git ? "git" : "drive"} size={22} stroke={git ? 1.6 : 1.5} /></span>
      <div>
        <h2>Open Vault from {service}</h2>
        <p>Choose the {git ? "repository" : "Drive folder"} that holds your notes. It’s downloaded to this device and kept in sync.</p>
      </div>
    </header>
    {#if git}
      <RepoPicker {busy} action={(repo) => action(repo.name)} onpick={(repo) => pull(repo.name, (dest) => app.cloneVault(repo, dest))} />
    {:else}
      <DriveBrowser {busy} {action} onpick={(folder) => pull(folder.name, (dest) => app.pullVault(folder.id, folder.name, dest))} />
    {/if}
  </div>
</Sheet>

<style>
  .pull {
    padding: 22px;
    overflow-y: auto;
  }
  header {
    display: flex;
    gap: 14px;
    margin-bottom: 18px;
  }
  .badge {
    display: grid;
    place-items: center;
    flex: none;
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: linear-gradient(160deg, #34c759, #0a9b41);
    color: #fff;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.15);
  }
  .badge.git {
    background: linear-gradient(160deg, #48484a, #1c1c1e);
  }
  h2 {
    margin: 0 0 4px;
    font: 700 17px var(--font-display);
  }
  p {
    margin: 0;
    color: var(--label-2);
    line-height: 1.45;
  }
</style>
