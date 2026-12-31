import { mkdir, rename, rmdir, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";

interface TestMount {
    root: string;
    replace: () => Promise<void>;
    restore: () => Promise<void>;
}

// Windows may lock the vault directory while SQLite has its database open.
// Switch a parent junction so the vault itself remains a real directory and
// its old handles stay open while the same path names an empty replacement.
export async function createTestMount(base: string): Promise<TestMount> {
    const windows = process.platform === "win32";
    const mount = join(base, "mount");
    const original = join(base, "original");
    const replacement = join(base, "replacement");
    const root = join(mount, "notes");

    if (windows) {
        await mkdir(original);
        await mkdir(join(replacement, "notes"), { recursive: true });
        await symlink(original, mount, "junction");
    }

    await mkdir(root, { recursive: true });

    return {
        root,

        async replace(): Promise<void> {
            if (windows) {
                await unlink(mount);
                await symlink(replacement, mount, "junction");
            } else {
                await rename(root, original);
                await mkdir(root);
            }
        },

        async restore(): Promise<void> {
            if (windows) {
                await unlink(mount);
                await symlink(original, mount, "junction");
            } else {
                await rmdir(root);
                await rename(original, root);
            }
        }
    };
}
