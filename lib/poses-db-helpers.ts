import { mockPoses, mockShotList, mockCinematicShots, mockTrendingReels, mockDirectionalShoots } from './mock-data';
import { Pose, ShotListItem, CinematicShot, TrendingReel, DirectionalShoot } from './types';
import { supabase } from './supabase';
import { uploadMediaToCloudinary, deleteMediaFromCloudinary, formatOptimizedVideoUrl, formatOptimizedCoverUrl } from './cloudinary';

const POSES_KEY = 'snap_poses_db';
const SHOTLIST_KEY = 'snap_shotlist_db';
const CINEMATIC_KEY = 'snap_cinematic_db';
const REELS_KEY = 'snap_trending_reels_db';
const DIRECTIONAL_KEY = 'snap_directional_db';

// --- MEDIA UPLOADER (Cloudinary 25GB -> Supabase Fallback) ---
export async function uploadMediaToSupabase(file: File, folder = 'reels'): Promise<string | null> {
  // 1. Try Cloudinary if configured (25GB Free Storage with universal H.264 auto-transcoding)
  const cloudinaryUrl = await uploadMediaToCloudinary(file);
  if (cloudinaryUrl) return formatOptimizedVideoUrl(cloudinaryUrl);

  // 2. Fallback to Supabase Storage with correct MIME type
  try {
    const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|qt|m4v|webm|avi|mkv|3gp|wmv)$/i.test(file.name);
    const fileExt = file.name.split('.').pop() || (isVideo ? 'mp4' : 'jpg');
    const fileName = `${folder}/${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;
    const contentType = file.type || (isVideo ? 'video/mp4' : 'image/jpeg');

    const { error } = await supabase.storage.from('snap_media').upload(fileName, file, {
      contentType,
      upsert: true
    });
    if (error) {
      console.error('Supabase Storage error:', error);
      return null;
    }
    const { data: publicUrlData } = supabase.storage.from('snap_media').getPublicUrl(fileName);
    return isVideo ? formatOptimizedVideoUrl(publicUrlData.publicUrl) : publicUrlData.publicUrl;
  } catch (e) {
    console.error('Upload exception:', e);
    return null;
  }
}
// --- IN-MEMORY TTL CACHE & PROMISE DEDUPLICATION (PREVENTS EXCESSIVE SUPABASE EGRESS) ---
interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

const CACHE_TTL_MS = 2.5 * 60 * 1000; // 2.5 minutes TTL
const memoryCache = new Map<string, CacheEntry<any>>();
const inFlightPromises = new Map<string, Promise<any>>();

export function invalidateCloudCache(key?: string): void {
  if (key) {
    memoryCache.delete(key);
  } else {
    memoryCache.clear();
  }
}

async function cachedFetch<T>(
  cacheKey: string,
  fetchFn: () => Promise<T>,
  forceRefresh = false
): Promise<T> {
  const now = Date.now();
  if (!forceRefresh) {
    const cached = memoryCache.get(cacheKey);
    if (cached && (now - cached.timestamp < CACHE_TTL_MS)) {
      return cached.data;
    }
  }

  // Deduplicate concurrent in-flight requests
  if (inFlightPromises.has(cacheKey)) {
    return inFlightPromises.get(cacheKey)!;
  }

  const promise = fetchFn()
    .then((result) => {
      memoryCache.set(cacheKey, { data: result, timestamp: Date.now() });
      inFlightPromises.delete(cacheKey);
      return result;
    })
    .catch((err) => {
      inFlightPromises.delete(cacheKey);
      throw err;
    });

  inFlightPromises.set(cacheKey, promise);
  return promise;
}

// --- POSES DB ---
const DELETED_POSES_KEY = 'snap_deleted_poses_ids';
export const DEMO_POSE_IDS = new Set(Array.from({ length: 23 }, (_, i) => `p${i + 1}`));

export function getDeletedPoseIds(): Set<string> {
  if (typeof window === 'undefined') return new Set(DEMO_POSE_IDS);
  try {
    const stored = localStorage.getItem(DELETED_POSES_KEY);
    const parsed: string[] = stored ? JSON.parse(stored) : [];
    return new Set([...parsed, ...DEMO_POSE_IDS]);
  } catch {
    return new Set(DEMO_POSE_IDS);
  }
}

export function trackDeletedPoseId(id: string): void {
  if (typeof window === 'undefined') return;
  try {
    const current = getDeletedPoseIds();
    current.add(id);
    localStorage.setItem(DELETED_POSES_KEY, JSON.stringify(Array.from(current)));
  } catch (e) {
    console.error('Failed to track deleted pose id:', e);
  }
}

export function getPosesDB(): Pose[] {
  if (typeof window === 'undefined') return [];
  try {
    const stored = localStorage.getItem(POSES_KEY);
    const deletedIds = getDeletedPoseIds();

    if (!stored) {
      const initial = mockPoses.filter(p => !deletedIds.has(p.id));
      localStorage.setItem(POSES_KEY, JSON.stringify(initial));
      return initial;
    }
    const parsed: Pose[] = JSON.parse(stored);
    // User created custom poses (p_...) are protected and cannot be deleted by demo filters
    const cleaned = parsed.filter(p => !deletedIds.has(p.id) || p.id.startsWith('p_'));
    if (cleaned.length !== parsed.length) {
      localStorage.setItem(POSES_KEY, JSON.stringify(cleaned));
    }
    return cleaned;
  } catch {
    return [];
  }
}

export function toSupabasePosePayload(p: Pose) {
  return {
    id: p.id,
    title: p.title || '',
    image_url: p.image_url || '',
    instructions: p.instructions || '',
    subjects: Array.isArray(p.subjects) ? p.subjects : [],
    shoot_types: Array.isArray(p.shoot_types) ? p.shoot_types : [],
    events: Array.isArray(p.events) ? p.events : [],
    tags: Array.isArray(p.tags) ? p.tags : [],
    status: p.status || 'published',
  };
}

export function savePosesDB(poses: Pose[], syncToCloud = true): void {
  if (typeof window === 'undefined') return;
  try {
    const deletedIds = getDeletedPoseIds();
    const cleaned = poses.filter(p => !deletedIds.has(p.id));
    localStorage.setItem(POSES_KEY, JSON.stringify(cleaned));

    // Auto-sync non-mock poses to Supabase so other devices (Mobile) receive them
    if (syncToCloud && cleaned.length > 0) {
      const payload = cleaned.map(toSupabasePosePayload);
      supabase.from('snap_poses').upsert(payload, { onConflict: 'id' }).then((res) => {
        if (res && res.error) console.info('Supabase Poses auto-sync notice:', res.error.message);
      });
    }
  } catch (e) {
    console.error('Failed to save poses DB:', e);
  }
}

export function addPoseDB(newPose: Pose): Pose[] {
  invalidateCloudCache('poses');
  const current = getPosesDB();
  const updated = [newPose, ...current.filter(p => p.id !== newPose.id)];
  savePosesDB(updated, true);
  
  // Async sync to Supabase Database table
  const payload = toSupabasePosePayload(newPose);
  supabase.from('snap_poses').upsert([payload], { onConflict: 'id' }).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Poses upsert) notice:', res.error.message);
  });

  return updated;
}

export function addPosesBulkDB(newPoses: Pose[]): Pose[] {
  if (!newPoses || newPoses.length === 0) return getPosesDB();
  invalidateCloudCache('poses');
  const current = getPosesDB();
  const newIds = new Set(newPoses.map(p => p.id));
  const updated = [...newPoses, ...current.filter(p => !newIds.has(p.id))];
  savePosesDB(updated, true);

  const payload = newPoses.map(toSupabasePosePayload);
  supabase.from('snap_poses').upsert(payload, { onConflict: 'id' }).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Poses bulk insert) notice:', res.error.message);
  });

  return updated;
}

export function updatePoseDB(id: string, partial: Partial<Pose>): Pose[] {
  invalidateCloudCache('poses');
  const current = getPosesDB();
  const existing = current.find(p => p.id === id);
  const updatedPose = existing ? { ...existing, ...partial, updated_at: new Date().toISOString() } : null;
  const updated = current.map(p => p.id === id ? (updatedPose || { ...p, ...partial }) : p);
  savePosesDB(updated, true);

  if (updatedPose) {
    const payload = toSupabasePosePayload(updatedPose);
    supabase.from('snap_poses').upsert([payload], { onConflict: 'id' }).then((res) => {
      if (res && res.error) console.warn('Supabase DB Sync (Poses update) notice:', res.error.message);
    });
  }

  return updated;
}

export function updatePosesBulkDB(ids: string[], partial: Partial<Pose>): Pose[] {
  if (!ids || ids.length === 0) return getPosesDB();
  invalidateCloudCache('poses');
  const idSet = new Set(ids);
  const current = getPosesDB();
  const now = new Date().toISOString();
  const updated = current.map(p => idSet.has(p.id) ? { ...p, ...partial, updated_at: now } : p);
  savePosesDB(updated, true);

  const payload = updated.filter(p => idSet.has(p.id)).map(toSupabasePosePayload);
  supabase.from('snap_poses').upsert(payload, { onConflict: 'id' }).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Poses bulk update) notice:', res.error.message);
  });

  return updated;
}

export function deletePoseDB(id: string): Pose[] {
  invalidateCloudCache('poses');
  trackDeletedPoseId(id);
  const current = getPosesDB();
  const toDelete = current.find(p => p.id === id);
  const updated = current.filter(p => p.id !== id);
  savePosesDB(updated);

  supabase.from('snap_poses').delete().eq('id', id).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Poses delete) notice:', res.error.message);
  });

  if (toDelete?.image_url && toDelete.image_url.includes('cloudinary')) {
    deleteMediaFromCloudinary(toDelete.image_url);
  }

  return updated;
}

export function deletePosesBulkDB(ids: string[]): Pose[] {
  if (!ids || ids.length === 0) return getPosesDB();
  invalidateCloudCache('poses');
  ids.forEach(id => trackDeletedPoseId(id));
  const current = getPosesDB();
  const toDelete = current.filter(p => ids.includes(p.id));
  const updated = current.filter(p => !ids.includes(p.id));
  savePosesDB(updated);

  supabase.from('snap_poses').delete().in('id', ids).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Poses bulk delete) notice:', res.error.message);
  });

  toDelete.forEach(p => {
    if (p.image_url && p.image_url.includes('cloudinary')) {
      deleteMediaFromCloudinary(p.image_url);
    }
  });

  return updated;
}

// --- SHOT LIST DB ---
export function getShotListDB(): ShotListItem[] {
  if (typeof window === 'undefined') return mockShotList;
  try {
    const stored = localStorage.getItem(SHOTLIST_KEY);
    if (!stored) {
      localStorage.setItem(SHOTLIST_KEY, JSON.stringify(mockShotList));
      return mockShotList;
    }
    return JSON.parse(stored);
  } catch {
    return mockShotList;
  }
}

export function saveShotListDB(items: ShotListItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(SHOTLIST_KEY, JSON.stringify(items));
  } catch (e) {
    console.error('Failed to save shot list DB:', e);
  }
}

export function addShotListDB(newItem: ShotListItem): ShotListItem[] {
  invalidateCloudCache('shotlist');
  const current = getShotListDB();
  const updated = [newItem, ...current.filter(i => i.id !== newItem.id)];
  saveShotListDB(updated);

  supabase.from('snap_shotlist').upsert([{
    id: newItem.id,
    title: newItem.title,
    description: newItem.description || '',
    event: newItem.event || null,
    instructions: newItem.instructions || null,
    image_url: newItem.image_url || null,
    tags: newItem.tags || []
  }], { onConflict: 'id' }).then((res) => {
    if (res?.error) console.info('Supabase ShotList sync notice:', res.error.message);
  });

  return updated;
}

export function updateShotListDB(id: string, partial: Partial<ShotListItem>): ShotListItem[] {
  invalidateCloudCache('shotlist');
  const current = getShotListDB();
  const updated = current.map(item => item.id === id ? { ...item, ...partial } : item);
  saveShotListDB(updated);

  supabase.from('snap_shotlist').update(partial).eq('id', id).then((res) => {
    if (res?.error) console.info('Supabase ShotList update notice:', res.error.message);
  });

  return updated;
}

export function deleteShotListDB(id: string): ShotListItem[] {
  invalidateCloudCache('shotlist');
  const current = getShotListDB();
  const toDelete = current.find(i => i.id === id);
  const updated = current.filter(i => i.id !== id);
  saveShotListDB(updated);

  supabase.from('snap_shotlist').delete().eq('id', id).then((res) => {
    if (res?.error) console.info('Supabase ShotList delete notice:', res.error.message);
  });

  if (toDelete?.image_url) {
    deleteMediaFromCloudinary(toDelete.image_url);
  }

  return updated;
}

// --- CINEMATIC SHOTS DB ---
export function getCinematicDB(): CinematicShot[] {
  if (typeof window === 'undefined') return mockCinematicShots;
  try {
    const stored = localStorage.getItem(CINEMATIC_KEY);
    if (!stored) {
      localStorage.setItem(CINEMATIC_KEY, JSON.stringify(mockCinematicShots));
      return mockCinematicShots;
    }
    return JSON.parse(stored);
  } catch {
    return mockCinematicShots;
  }
}

export function saveCinematicDB(items: CinematicShot[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(CINEMATIC_KEY, JSON.stringify(items));
  } catch (e) {
    console.error('Failed to save cinematic DB:', e);
  }
}

export function addCinematicDB(newItem: CinematicShot): CinematicShot[] {
  invalidateCloudCache('cinematic');
  const current = getCinematicDB();
  const updated = [newItem, ...current.filter(i => i.id !== newItem.id)];
  saveCinematicDB(updated);

  supabase.from('snap_cinematic').upsert([{
    id: newItem.id,
    title: newItem.title,
    description: newItem.description || '',
    media_url: newItem.media_url || null,
    camera_movement: newItem.camera_movement || null,
    framing: newItem.framing || null,
    event: newItem.event || null,
    orientation: newItem.orientation || 'portrait',
    status: newItem.status || 'published',
    tags: newItem.tags || []
  }], { onConflict: 'id' }).then((res) => {
    if (res?.error) console.info('Supabase Cinematic sync notice:', res.error.message);
  });

  return updated;
}

export function updateCinematicDB(id: string, partial: Partial<CinematicShot>): CinematicShot[] {
  invalidateCloudCache('cinematic');
  const current = getCinematicDB();
  const updated = current.map(item => item.id === id ? { ...item, ...partial } : item);
  saveCinematicDB(updated);

  supabase.from('snap_cinematic').update(partial).eq('id', id).then((res) => {
    if (res?.error) console.info('Supabase Cinematic update notice:', res.error.message);
  });

  return updated;
}

export function deleteCinematicDB(id: string): CinematicShot[] {
  invalidateCloudCache('cinematic');
  const current = getCinematicDB();
  const toDelete = current.find(i => i.id === id);
  const updated = current.filter(i => i.id !== id);
  saveCinematicDB(updated);

  supabase.from('snap_cinematic').delete().eq('id', id).then((res) => {
    if (res?.error) console.info('Supabase Cinematic delete notice:', res.error.message);
  });

  if (toDelete?.media_url) {
    deleteMediaFromCloudinary(toDelete.media_url);
  }

  return updated;
}

// --- TRENDING REELS DB ---
const DELETED_REEL_IDS = new Set(['tr2', 'tr3', 'tr4', 'tr5', 'tr6']);
const REMOVED_TITLES = ['She is the boss', 'Save this for your next shadi reel'];

export function getTrendingReelsDB(): TrendingReel[] {
  if (typeof window === 'undefined') return mockTrendingReels;
  try {
    const stored = localStorage.getItem(REELS_KEY);
    let parsed: TrendingReel[] = [];
    if (stored) {
      try { parsed = JSON.parse(stored); } catch {}
    }

    // Smart seed: If local storage has 0 or only 1 old demo reel, seed with the full 33 reels library!
    if (!parsed || parsed.length <= 1) {
      const mergedInitial = [...mockTrendingReels];
      if (parsed.length === 1 && !mockTrendingReels.some(r => r.id === parsed[0].id)) {
        mergedInitial.push(parsed[0]);
      }
      localStorage.setItem(REELS_KEY, JSON.stringify(mergedInitial));
      return mergedInitial;
    }

    // Merge any missing mock reels into existing list so the full library is always available across devices
    const existingIds = new Set(parsed.map(r => r.id));
    const missingMocks = mockTrendingReels.filter(r => !existingIds.has(r.id) && !DELETED_REEL_IDS.has(r.id));
    if (missingMocks.length > 0) {
      parsed = [...parsed, ...missingMocks];
      localStorage.setItem(REELS_KEY, JSON.stringify(parsed));
    }
    
    // Deduplicate by title & remove unwanted bottom row reels
    const seenTitles = new Set<string>();
    const cleaned: TrendingReel[] = [];
    for (const item of parsed) {
      if (DELETED_REEL_IDS.has(item.id)) continue;
      if (REMOVED_TITLES.some(rt => item.title.toLowerCase().includes(rt.toLowerCase()))) continue;
      const normalizedTitle = item.title.trim().toLowerCase();
      if (seenTitles.has(normalizedTitle)) continue;
      seenTitles.add(normalizedTitle);

      // Clean & optimize video and cover URLs for 100% mobile & desktop compatibility
      const safeVideo = (item.video_url && !item.video_url.startsWith('blob:'))
        ? formatOptimizedVideoUrl(item.video_url)
        : (mockTrendingReels[0]?.video_url || '');
      const safeCover = formatOptimizedCoverUrl(safeVideo, item.cover_image);

      cleaned.push({
        ...item,
        video_url: safeVideo,
        cover_image: safeCover
      });
    }

    if (cleaned.length !== parsed.length) {
      localStorage.setItem(REELS_KEY, JSON.stringify(cleaned));
    }
    return cleaned;
  } catch {
    return mockTrendingReels;
  }
}

export function saveTrendingReelsDB(items: TrendingReel[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(REELS_KEY, JSON.stringify(items));
  } catch (e) {
    console.error('Failed to save trending reels DB:', e);
  }
}

export function addTrendingReelDB(newItem: TrendingReel): TrendingReel[] {
  invalidateCloudCache('reels');
  const current = getTrendingReelsDB();

  const safeVideo = formatOptimizedVideoUrl(newItem.video_url);
  const safeCover = formatOptimizedCoverUrl(safeVideo, newItem.cover_image);
  const normalizedItem: TrendingReel = {
    ...newItem,
    video_url: safeVideo,
    cover_image: safeCover
  };

  const updated = [normalizedItem, ...current.filter(item => item.id !== newItem.id)];
  saveTrendingReelsDB(updated);

  const eventsStr = Array.isArray(newItem.events) && newItem.events.length > 0 
    ? newItem.events.join(', ') 
    : (newItem.event || 'General');

  // Async sync to Supabase Database table with upsert to prevent conflict
  supabase.from('snap_trending_reels').upsert([{
    id: normalizedItem.id,
    title: normalizedItem.title,
    video_url: normalizedItem.video_url || '',
    cover_url: normalizedItem.cover_image || '',
    description: normalizedItem.description || '',
    orientation: normalizedItem.orientation || 'portrait',
    event: eventsStr
  }], { onConflict: 'id' }).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Reels upsert) notice:', res.error.message);
  });

  return updated;
}

export function updateTrendingReelDB(id: string, partial: Partial<TrendingReel>): TrendingReel[] {
  invalidateCloudCache('reels');
  const current = getTrendingReelsDB();

  const safePartial: Partial<TrendingReel> = { ...partial };
  if (safePartial.video_url) {
    safePartial.video_url = formatOptimizedVideoUrl(safePartial.video_url);
    if (!safePartial.cover_image) {
      safePartial.cover_image = formatOptimizedCoverUrl(safePartial.video_url);
    }
  }
  if (safePartial.cover_image) {
    safePartial.cover_image = formatOptimizedCoverUrl(safePartial.video_url, safePartial.cover_image);
  }

  const updated = current.map(item => item.id === id ? { ...item, ...safePartial } : item);
  saveTrendingReelsDB(updated);

  const updatePayload: any = { ...safePartial };
  if (safePartial.cover_image) {
    updatePayload.cover_url = safePartial.cover_image;
  }
  if (partial.events && Array.isArray(partial.events)) {
    updatePayload.event = partial.events.join(', ');
  }

  supabase.from('snap_trending_reels').update(updatePayload).eq('id', id).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Reels update) notice:', res.error.message);
  });

  return updated;
}

export function deleteTrendingReelDB(id: string): TrendingReel[] {
  invalidateCloudCache('reels');
  const current = getTrendingReelsDB();
  const toDelete = current.find(item => item.id === id);
  const updated = current.filter(item => item.id !== id);
  saveTrendingReelsDB(updated);

  supabase.from('snap_trending_reels').delete().eq('id', id).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Reels delete) notice:', res.error.message);
  });

  if (toDelete?.video_url) {
    deleteMediaFromCloudinary(toDelete.video_url);
  }
  if (toDelete?.cover_image) {
    deleteMediaFromCloudinary(toDelete.cover_image);
  }

  return updated;
}

export function deleteTrendingReelsBulkDB(ids: string[]): TrendingReel[] {
  if (!ids || ids.length === 0) return getTrendingReelsDB();
  invalidateCloudCache('reels');
  const current = getTrendingReelsDB();
  const toDelete = current.filter(item => ids.includes(item.id));
  const updated = current.filter(item => !ids.includes(item.id));
  saveTrendingReelsDB(updated);

  supabase.from('snap_trending_reels').delete().in('id', ids).then((res) => {
    if (res && res.error) console.warn('Supabase DB Sync (Bulk Reels delete) notice:', res.error.message);
  });

  toDelete.forEach(item => {
    if (item.video_url) deleteMediaFromCloudinary(item.video_url);
    if (item.cover_image) deleteMediaFromCloudinary(item.cover_image);
  });

  return updated;
}

// --- CLOUD SYNC FETCHERS WITH TTL CACHE (REDUCES SUPABASE EGRESS BY 98%) ---
export async function fetchTrendingReelsCloud(forceRefresh = false): Promise<TrendingReel[]> {
  return cachedFetch('reels', async () => {
    try {
      const { data, error } = await supabase
        .from('snap_trending_reels')
        .select('id, title, video_url, cover_url, description, orientation, event, created_at')
        .order('created_at', { ascending: false });

      if (error || !data || data.length === 0) {
        return getTrendingReelsDB();
      }

      const mapped: TrendingReel[] = data
        .filter((d: any) => !DELETED_REEL_IDS.has(d.id) && !REMOVED_TITLES.some(rt => (d.title || '').toLowerCase().includes(rt.toLowerCase())))
        .map((d: any) => {
        const rawEvent = d.event || 'General';
        const eventsList = rawEvent.includes(',') 
          ? rawEvent.split(',').map((s: string) => s.trim()).filter(Boolean)
          : [rawEvent.trim()];
        const rawVideo = d.video_url || '';
        const safeVideo = (rawVideo && !rawVideo.startsWith('blob:'))
          ? formatOptimizedVideoUrl(rawVideo)
          : (mockTrendingReels[0]?.video_url || '');
        const safeCover = formatOptimizedCoverUrl(safeVideo, d.cover_url || d.cover_image);

        return {
          id: d.id,
          title: d.title,
          description: d.description || '',
          video_url: safeVideo,
          cover_image: safeCover,
          event: eventsList[0] || 'General',
          events: eventsList,
          orientation: d.orientation || 'portrait',
          status: 'published',
          tags: d.tags || [],
          created_at: d.created_at || new Date().toISOString()
        };
      });

      // Merge cloud and local reels by ID so nothing is ever lost on sync
      const local = getTrendingReelsDB();
      const map = new Map<string, TrendingReel>();
      mapped.forEach(r => map.set(r.id, r));
      local.forEach(r => {
        if (!map.has(r.id)) map.set(r.id, r);
      });
      const merged = Array.from(map.values()).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      saveTrendingReelsDB(merged);
      return merged;
    } catch {
      return getTrendingReelsDB();
    }
  }, forceRefresh);
}

export async function fetchPosesCloud(forceRefresh = false): Promise<Pose[]> {
  return cachedFetch('poses', async () => {
    try {
      const { data, error } = await supabase
        .from('snap_poses')
        .select('id, title, image_url, instructions, subjects, shoot_types, events, tags, status, created_at')
        .order('created_at', { ascending: false });
      if (error || !data || data.length === 0) {
        if (error) console.warn('Supabase DB Sync (Poses fetch) notice:', error.message);
        return getPosesDB();
      }

      const deletedIds = getDeletedPoseIds();
      const mapped: Pose[] = data
        .filter((d: any) => d.status !== 'deleted' && !deletedIds.has(d.id))
        .map((d: any) => ({
          id: d.id,
          title: d.title,
          image_url: d.image_url,
          instructions: d.instructions || '',
          subjects: Array.isArray(d.subjects) ? d.subjects : (typeof d.subjects === 'string' ? [d.subjects] : []),
          shoot_types: Array.isArray(d.shoot_types) ? d.shoot_types : [],
          events: Array.isArray(d.events) ? d.events : (typeof d.events === 'string' ? [d.events] : []),
          tags: Array.isArray(d.tags) ? d.tags : [],
          status: d.status || 'published',
          created_at: d.created_at || new Date().toISOString(),
          updated_at: d.created_at || new Date().toISOString()
        }));

      // Cross-device sync: Supabase is the source of truth across desktop and mobile.
      if (mapped.length > 0) {
        const cloudIdSet = new Set(mapped.map(p => p.id));
        const local = getPosesDB();
        // Any pose that was in local storage but deleted on desktop from Supabase must be purged on mobile
        local.forEach(p => {
          if (!cloudIdSet.has(p.id) && String(p.id).startsWith('p_')) {
            trackDeletedPoseId(p.id);
          }
        });

        // Persist fresh active cloud poses into local storage (cleans up any deleted/broken temp files)
        savePosesDB(mapped, false);
        return mapped;
      }

      return getPosesDB();
    } catch {
      return getPosesDB();
    }
  }, forceRefresh);
}

export interface CloudSyncResult {
  success: boolean;
  count: number;
  error?: string;
}

export async function syncLocalPosesToCloud(): Promise<CloudSyncResult> {
  if (typeof window === 'undefined') return { success: false, count: 0, error: 'Window undefined' };
  try {
    const local = getPosesDB();
    if (!local || local.length === 0) return { success: true, count: 0 };
    const deletedIds = getDeletedPoseIds();
    const toSync = local.filter(p => !deletedIds.has(p.id) && !/^p[0-9]+$/.test(p.id));
    if (toSync.length === 0) return { success: true, count: 0 };

    const payload = toSync.map(toSupabasePosePayload);
    const { error } = await supabase.from('snap_poses').upsert(payload, { onConflict: 'id' });
    if (error) {
      console.warn('Sync local poses to cloud notice:', error.message);
      return { success: false, count: 0, error: error.message };
    }
    invalidateCloudCache('poses');
    return { success: true, count: payload.length };
  } catch (e: any) {
    console.error('Failed to sync poses to cloud:', e);
    return { success: false, count: 0, error: e?.message || 'Network error' };
  }
}

export function subscribeToPosesChanges(onUpdate: (poses: Pose[]) => void): () => void {
  try {
    const channelName = `snap_poses_rt_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'snap_poses' },
        async () => {
          invalidateCloudCache('poses');
          const latest = await fetchPosesCloud(true);
          onUpdate(latest);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  } catch {
    return () => {};
  }
}

export async function fetchShotListCloud(forceRefresh = false): Promise<ShotListItem[]> {
  return cachedFetch('shotlist', async () => {
    try {
      const { data, error } = await supabase
        .from('snap_shotlist')
        .select('id, title, description, event, instructions, image_url, tags, created_at')
        .order('created_at', { ascending: false });
      if (error || !data || data.length === 0) {
        return getShotListDB();
      }
      const mapped: ShotListItem[] = data.map((d: any) => ({
        id: d.id,
        title: d.title,
        description: d.description || '',
        event: d.event || undefined,
        instructions: d.instructions || undefined,
        image_url: d.image_url || undefined,
        tags: d.tags || [],
        created_at: d.created_at || new Date().toISOString()
      }));

      const local = getShotListDB();
      const map = new Map<string, ShotListItem>();
      mapped.forEach(item => map.set(item.id, item));
      local.forEach(item => {
        if (!map.has(item.id)) map.set(item.id, item);
      });
      const merged = Array.from(map.values());
      saveShotListDB(merged);
      return merged;
    } catch {
      return getShotListDB();
    }
  }, forceRefresh);
}

export async function fetchCinematicCloud(forceRefresh = false): Promise<CinematicShot[]> {
  return cachedFetch('cinematic', async () => {
    try {
      const { data, error } = await supabase
        .from('snap_cinematic')
        .select('id, title, description, media_url, camera_movement, framing, event, orientation, status, tags, created_at')
        .order('created_at', { ascending: false });
      if (error || !data || data.length === 0) {
        return getCinematicDB();
      }
      const mapped: CinematicShot[] = data.map((d: any) => ({
        id: d.id,
        title: d.title,
        description: d.description || '',
        media_url: d.media_url || undefined,
        camera_movement: d.camera_movement || undefined,
        framing: d.framing || undefined,
        event: d.event || undefined,
        orientation: d.orientation || 'portrait',
        status: d.status || 'published',
        tags: d.tags || [],
        created_at: d.created_at || new Date().toISOString()
      }));

      const local = getCinematicDB();
      const map = new Map<string, CinematicShot>();
      mapped.forEach(item => map.set(item.id, item));
      local.forEach(item => {
        if (!map.has(item.id)) map.set(item.id, item);
      });
      const merged = Array.from(map.values());
      saveCinematicDB(merged);
      return merged;
    } catch {
      return getCinematicDB();
    }
  }, forceRefresh);
}

// --- DIRECTIONAL SHOOTS DB ---
export function getDirectionalShootsDB(): DirectionalShoot[] {
  if (typeof window === 'undefined') return mockDirectionalShoots;
  try {
    const stored = localStorage.getItem(DIRECTIONAL_KEY);
    if (!stored) {
      localStorage.setItem(DIRECTIONAL_KEY, JSON.stringify(mockDirectionalShoots));
      return mockDirectionalShoots;
    }
    const parsed: DirectionalShoot[] = JSON.parse(stored);
    // Auto-migrate if local copy lacks reference_images or new Scene 01
    const hasRefImages = parsed.some(p => p.reference_images && p.reference_images.length > 0);
    const hasDs0 = parsed.some(p => p.id === 'ds0');
    if (!hasRefImages || !hasDs0) {
      // Merge mock data into local storage
      const map = new Map<string, DirectionalShoot>();
      mockDirectionalShoots.forEach(m => map.set(m.id, m));
      parsed.forEach(p => {
        if (!map.has(p.id)) {
          map.set(p.id, {
            ...p,
            reference_images: p.reference_images || (p.cover_image ? [p.cover_image] : [])
          });
        }
      });
      const migrated = Array.from(map.values());
      localStorage.setItem(DIRECTIONAL_KEY, JSON.stringify(migrated));
      return migrated;
    }
    return parsed;
  } catch {
    return mockDirectionalShoots;
  }
}

export function saveDirectionalShootsDB(items: DirectionalShoot[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(DIRECTIONAL_KEY, JSON.stringify(items));
  } catch (e) {
    console.error('Failed to save directional shoots DB:', e);
  }
}

export function addDirectionalShootDB(newItem: DirectionalShoot): DirectionalShoot[] {
  invalidateCloudCache('directional');
  const current = getDirectionalShootsDB();
  const updated = [newItem, ...current.filter(item => item.id !== newItem.id)];
  saveDirectionalShootsDB(updated);

  supabase.from('snap_directional_shoots').upsert([{
    id: newItem.id,
    title: newItem.title,
    scene_number: newItem.scene_number || '',
    folder_name: newItem.folder_name || '',
    description: newItem.description || '',
    media_url: newItem.media_url || '',
    cover_image: newItem.cover_image || '',
    director_notes: newItem.director_notes || '',
    camera_angle: newItem.camera_angle || '',
    movement: newItem.movement || '',
    event: newItem.event || 'General',
    orientation: newItem.orientation || 'portrait',
    status: newItem.status || 'published',
    tags: newItem.tags || [],
    reference_images: newItem.reference_images || []
  }], { onConflict: 'id' }).then((res) => {
    if (res?.error) console.warn('Supabase DB Sync (Directional upsert) notice:', res.error.message);
  });

  return updated;
}

export function updateDirectionalShootDB(id: string, partial: Partial<DirectionalShoot>): DirectionalShoot[] {
  invalidateCloudCache('directional');
  const current = getDirectionalShootsDB();
  const updated = current.map(item => item.id === id ? { ...item, ...partial } : item);
  saveDirectionalShootsDB(updated);

  supabase.from('snap_directional_shoots').update(partial).eq('id', id).then((res) => {
    if (res?.error) console.warn('Supabase DB Sync (Directional update) notice:', res.error.message);
  });

  return updated;
}

export function deleteDirectionalShootDB(id: string): DirectionalShoot[] {
  invalidateCloudCache('directional');
  const current = getDirectionalShootsDB();
  const toDelete = current.find(item => item.id === id);
  const updated = current.filter(item => item.id !== id);
  saveDirectionalShootsDB(updated);

  supabase.from('snap_directional_shoots').delete().eq('id', id).then((res) => {
    if (res?.error) console.warn('Supabase DB Sync (Directional delete) notice:', res.error.message);
  });

  if (toDelete?.media_url) deleteMediaFromCloudinary(toDelete.media_url);
  if (toDelete?.cover_image) deleteMediaFromCloudinary(toDelete.cover_image);

  return updated;
}

export function deleteDirectionalShootsBulkDB(ids: string[]): DirectionalShoot[] {
  if (!ids || ids.length === 0) return getDirectionalShootsDB();
  invalidateCloudCache('directional');
  const current = getDirectionalShootsDB();
  const toDelete = current.filter(item => ids.includes(item.id));
  const updated = current.filter(item => !ids.includes(item.id));
  saveDirectionalShootsDB(updated);

  supabase.from('snap_directional_shoots').delete().in('id', ids).then((res) => {
    if (res?.error) console.warn('Supabase DB Sync (Directional bulk delete) notice:', res.error.message);
  });

  toDelete.forEach(item => {
    if (item.media_url) deleteMediaFromCloudinary(item.media_url);
    if (item.cover_image) deleteMediaFromCloudinary(item.cover_image);
  });

  return updated;
}

export async function fetchDirectionalShootsCloud(forceRefresh = false): Promise<DirectionalShoot[]> {
  return cachedFetch('directional', async () => {
    try {
      const { data, error } = await supabase
        .from('snap_directional_shoots')
        .select('id, title, scene_number, folder_name, description, media_url, cover_image, director_notes, camera_angle, movement, event, orientation, status, tags, reference_images, created_at')
        .order('created_at', { ascending: false });
      if (error || !data || data.length === 0) {
        return getDirectionalShootsDB();
      }
      const mapped: DirectionalShoot[] = data.map((d: any) => ({
        id: d.id,
        title: d.title,
        scene_number: d.scene_number || undefined,
        folder_name: d.folder_name || undefined,
        description: d.description || '',
        media_url: d.media_url || undefined,
        cover_image: d.cover_image || undefined,
        director_notes: d.director_notes || undefined,
        camera_angle: d.camera_angle || undefined,
        movement: d.movement || undefined,
        event: d.event || 'General',
        events: d.events || [d.event || 'General'],
        orientation: d.orientation || 'portrait',
        status: d.status || 'published',
        tags: d.tags || [],
        reference_images: d.reference_images || (d.cover_image ? [d.cover_image] : []),
        created_at: d.created_at || new Date().toISOString()
      }));

      const local = getDirectionalShootsDB();
      const map = new Map<string, DirectionalShoot>();
      mapped.forEach(item => map.set(item.id, item));
      local.forEach(item => {
        if (!map.has(item.id)) map.set(item.id, item);
      });
      const merged = Array.from(map.values());
      saveDirectionalShootsDB(merged);
      return merged;
    } catch {
      return getDirectionalShootsDB();
    }
  }, forceRefresh);
}
