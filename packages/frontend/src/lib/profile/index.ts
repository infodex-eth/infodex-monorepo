// Barrel for `src/lib/profile/` (M23.10) — the publisher profile schema +
// edit write path backing the `/user/:address` page.

export {
  PROFILE_MANIFEST_VERSION,
  buildProfileManifest,
  isEmptyProfile,
  parseProfileManifest,
  profileManifestToBytes,
  safeHttpUrl,
  type ProfileLink,
  type ProfileManifest,
  type ProfileManifestInput,
} from "./manifest";

export {
  setProfileManifestWrite,
  uploadProfileImage,
  uploadProfileManifest,
  type ProfileUploadDeps,
  type ProfileUploadPhase,
} from "./profile-io";

export { useSetProfile, type ProfileEditPhase, type UseSetProfile } from "./use-set-profile";

export {
  useProfileImageUpload,
  type ProfileImageUploadPhase,
  type UseProfileImageUpload,
} from "./use-profile-image-upload";
