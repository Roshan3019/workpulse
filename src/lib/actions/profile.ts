"use server";

import { revalidatePath } from "next/cache";
import { env } from "../env";
import { getStore } from "../data";
import { requireSession } from "../session";
import { createSupabaseServerClient } from "../supabase/server";
import { changePasswordSchema, profileSchema, passwordSchema } from "../validation";

export type ProfileActionResult = { error?: string; ok?: boolean; message?: string };

const MAX_PHOTO_BYTES = 2 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function refreshProfile() {
  revalidatePath("/app/settings");
  revalidatePath("/app", "layout");
}

async function photoDataUrl(photo: File): Promise<string> {
  const bytes = Buffer.from(await photo.arrayBuffer());
  return `data:${photo.type};base64,${bytes.toString("base64")}`;
}

/** Edit name and, optionally, a profile photo in the current studio session. */
export async function updateProfileAction(formData: FormData): Promise<ProfileActionResult> {
  const session = await requireSession();
  const parsed = profileSchema.safeParse({ fullName: formData.get("fullName") });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check your name" };
  const photo = formData.get("photo");
  let avatarUrl: string | null | undefined;

  if (photo instanceof File && photo.size > 0) {
    if (!PHOTO_TYPES.has(photo.type)) return { error: "Choose a JPEG, PNG or WebP image" };
    if (photo.size > MAX_PHOTO_BYTES) return { error: "Profile photos must be 2 MB or smaller" };
    if (env.demoMode) {
      avatarUrl = await photoDataUrl(photo);
    } else {
      const supabase = await createSupabaseServerClient();
      const extension = photo.type === "image/png" ? "png" : photo.type === "image/webp" ? "webp" : "jpg";
      const path = `${session.user.id}/${crypto.randomUUID()}.${extension}`;
      const { error } = await supabase.storage.from("profile-photos").upload(path, photo, {
        contentType: photo.type,
        upsert: false,
      });
      if (error) return { error: error.message };
      // Private Storage objects are delivered through the authorised route;
      // never persist a public object URL in the profile or Auth metadata.
      avatarUrl = `/api/avatars/${path}`;
    }
  }

  try {
    await getStore().updateProfile(session.organization.id, session.user.id, {
      fullName: parsed.data.fullName,
      ...(avatarUrl !== undefined ? { avatarUrl } : {}),
    });
  } catch (error) {
    return { error: (error as Error).message };
  }

  if (!env.demoMode) {
    // Keep Auth metadata in step for other Supabase clients. The profile row
    // is already saved; a metadata failure should not roll back the edit.
    const supabase = await createSupabaseServerClient();
    await supabase.auth.updateUser({
      data: {
        full_name: parsed.data.fullName,
        ...(avatarUrl !== undefined ? { avatar_url: avatarUrl } : {}),
      },
    }).catch(() => undefined);
  }
  refreshProfile();
  return { ok: true, message: "Profile saved." };
}

/** Change a password only after verifying the signed-in user's current one. */
export async function changeProfilePasswordAction(formData: FormData): Promise<ProfileActionResult> {
  const session = await requireSession();
  const parsed = changePasswordSchema.safeParse({
    currentPassword: formData.get("currentPassword"),
    password: formData.get("password"),
    confirm: formData.get("confirm"),
  });
  if (!parsed.success) return { error: parsed.error.issues[0]?.message ?? "Check your passwords" };
  if (env.demoMode) return { ok: true, message: "Password changes need a connected account; your demo password was not changed." };

  const supabase = await createSupabaseServerClient();
  if (!session.user.email) return { error: "Your account has no email address" };
  const { error: verifyError } = await supabase.auth.signInWithPassword({
    email: session.user.email,
    password: parsed.data.currentPassword,
  });
  if (verifyError) return { error: "Your current password is incorrect" };
  const password = passwordSchema.safeParse(parsed.data.password);
  if (!password.success) return { error: password.error.issues[0]?.message ?? "Choose a stronger password" };
  const { error } = await supabase.auth.updateUser({ password: parsed.data.password });
  if (error) return { error: error.message };
  refreshProfile();
  return { ok: true, message: "Password changed." };
}
