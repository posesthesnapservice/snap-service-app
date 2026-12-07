import { ClientSelectionSession, Pose } from './types';
import { supabase } from './supabase';
import { getPosesDB, savePosesDB } from './poses-db-helpers';

const SELECTIONS_KEY = 'snap_client_selections_db';

// --- URL-SAFE BASE64 ENCODING / DECODING (UTF-8 & EMOJI SAFE) ---

export function toUrlSafeBase64(str: string): string {
  try {
    const bytes = encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (_, p1) => 
      String.fromCharCode(parseInt(p1, 16))
    );
    const b64 = typeof window !== 'undefined' 
      ? window.btoa(bytes) 
      : Buffer.from(bytes, 'binary').toString('base64');
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  } catch (e) {
    console.error('Failed to encode base64:', e);
    return '';
  }
}

export function fromUrlSafeBase64(b64: string): string {
  try {
    if (!b64) return '';
    let base64 = b64.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4) {
      base64 += '=';
    }
    const binary = typeof window !== 'undefined' 
      ? window.atob(base64) 
      : Buffer.from(base64, 'base64').toString('binary');
    return decodeURIComponent(
      Array.prototype.map.call(binary, (c: string) => 
        '%' + ('00' + c.charCodeAt(0).toString(16)).slice(-2)
      ).join('')
    );
  } catch (e) {
    console.error('Failed to decode base64:', e);
    return '';
  }
}

export function encodeSessionPayload(session: ClientSelectionSession, customPoses?: Pose[]): string {
  try {
    let posesList = customPoses || session.poses_snapshot;
    if (!posesList && typeof window !== 'undefined') {
      try {
        posesList = getPosesDB().filter(p => p.status !== 'hidden');
      } catch {}
    }

    // Include custom studio poses (lightweight fields to keep URL compact and 100% cross-device ready)
    const compactPoses = (posesList || []).slice(0, 60).map(p => ({
      i: p.id,
      t: p.title,
      u: p.image_url,
      s: p.subjects || [],
      e: p.events || [],
      st: p.status || 'published'
    }));

    const compact: any = {
      i: session.id,
      t: session.token,
      n: session.client_name,
      p: session.client_phone || '',
      e: session.event_type || '',
      d: session.event_date || '',
      m: session.notes_for_client || '',
      cm: session.content_mode || 'both',
      x: session.expires_at || '',
      c: session.created_at,
    };

    if (compactPoses.length > 0) {
      compact.ps = compactPoses;
    }

    return toUrlSafeBase64(JSON.stringify(compact));
  } catch {
    return '';
  }
}

export function decodeSessionPayload(encoded: string): ClientSelectionSession | null {
  if (!encoded) return null;
  try {
    const jsonStr = fromUrlSafeBase64(encoded);
    if (!jsonStr) return null;
    const c = JSON.parse(jsonStr);
    if (!c || !c.t || !c.n) return null;

    const timestamp = Date.now();
    let status: 'pending' | 'expired' = 'pending';
    if (c.x) {
      const expTime = new Date(c.x).getTime();
      if (timestamp > expTime) {
        status = 'expired';
      }
    }

    const posesSnapshot: Pose[] | undefined = Array.isArray(c.ps)
      ? c.ps.map((p: any) => ({
          id: p.i,
          title: p.t,
          image_url: p.u,
          instructions: '',
          subjects: Array.isArray(p.s) ? p.s : [],
          shoot_types: [],
          events: Array.isArray(p.e) ? p.e : [],
          tags: [],
          status: p.st || 'published',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        }))
      : undefined;

    return {
      id: c.i || `cs_${timestamp}`,
      token: c.t,
      client_name: c.n,
      client_phone: c.p || undefined,
      event_type: c.e || 'General',
      event_date: c.d || undefined,
      notes_for_client: c.m || undefined,
      content_mode: c.cm || 'both',
      selected_pose_ids: [],
      selected_reel_ids: [],
      poses_snapshot: posesSnapshot,
      status,
      expires_at: c.x || undefined,
      created_at: c.c || new Date(timestamp).toISOString(),
    };
  } catch (e) {
    console.error('decodeSessionPayload error:', e);
    return null;
  }
}

export function encodeSubmissionPayload(session: ClientSelectionSession): string {
  try {
    const compact = {
      i: session.id,
      t: session.token,
      n: session.client_name,
      p: session.client_phone || '',
      e: session.event_type || '',
      d: session.event_date || '',
      m: session.notes_for_client || '',
      cm: session.content_mode || 'both',
      cn: session.client_notes || '',
      sp: session.selected_pose_ids || [],
      sr: session.selected_reel_ids || [],
      st: 'submitted',
      sa: session.submitted_at || new Date().toISOString(),
      x: session.expires_at || '',
      c: session.created_at,
    };
    return toUrlSafeBase64(JSON.stringify(compact));
  } catch {
    return '';
  }
}

export function decodeSubmissionPayload(encoded: string): ClientSelectionSession | null {
  if (!encoded) return null;
  try {
    const jsonStr = fromUrlSafeBase64(encoded);
    if (!jsonStr) return null;
    const c = JSON.parse(jsonStr);
    if (!c || !c.t || !c.n) return null;

    return {
      id: c.i || `cs_${Date.now()}`,
      token: c.t,
      client_name: c.n,
      client_phone: c.p || undefined,
      event_type: c.e || 'General',
      event_date: c.d || undefined,
      notes_for_client: c.m || undefined,
      content_mode: c.cm || 'both',
      client_notes: c.cn || undefined,
      selected_pose_ids: Array.isArray(c.sp) ? c.sp : [],
      selected_reel_ids: Array.isArray(c.sr) ? c.sr : [],
      status: 'submitted',
      expires_at: c.x || undefined,
      created_at: c.c || new Date().toISOString(),
      submitted_at: c.sa || new Date().toISOString(),
    };
  } catch (e) {
    console.error('decodeSubmissionPayload error:', e);
    return null;
  }
}

// --- LOCAL STORAGE HELPERS ---

export function getClientSelectionsDB(): ClientSelectionSession[] {
  if (typeof window === 'undefined') return [];
  try {
    const stored = localStorage.getItem(SELECTIONS_KEY);
    if (!stored) return [];
    const list: ClientSelectionSession[] = JSON.parse(stored);
    const now = new Date().getTime();

    // Check expiry
    return list.map(item => {
      if (item.expires_at && item.status === 'pending') {
        const expTime = new Date(item.expires_at).getTime();
        if (now > expTime) {
          return { ...item, status: 'expired' as const };
        }
      }
      return item;
    });
  } catch {
    return [];
  }
}

export function saveClientSelectionsDB(items: ClientSelectionSession[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(SELECTIONS_KEY, JSON.stringify(items));
  } catch (e) {
    console.error('Failed to save client selections:', e);
  }
}

// --- CREATE SELECTION SESSION ---

export function createClientSelectionSession(params: {
  client_name: string;
  client_phone?: string;
  event_type?: string;
  event_date?: string;
  notes_for_client?: string;
  expiry_days?: number; // 0 or undefined for no expiry, or 3, 7, 14, 30
  content_mode?: 'both' | 'reels_only' | 'poses_only';
}): ClientSelectionSession {
  const current = getClientSelectionsDB();
  const timestamp = Date.now();
  const randomSuffix = Math.random().toString(36).substring(2, 7);
  const id = `cs_${timestamp}_${randomSuffix}`;
  const token = `cs_${randomSuffix}${Math.floor(Math.random() * 90 + 10)}`;

  let expires_at: string | undefined = undefined;
  if (params.expiry_days && params.expiry_days > 0) {
    expires_at = new Date(timestamp + params.expiry_days * 24 * 60 * 60 * 1000).toISOString();
  }

  const session: ClientSelectionSession = {
    id,
    token,
    client_name: params.client_name.trim(),
    client_phone: params.client_phone?.trim() || undefined,
    event_type: params.event_type?.trim() || 'General',
    event_date: params.event_date?.trim() || undefined,
    notes_for_client: params.notes_for_client?.trim() || undefined,
    content_mode: params.content_mode || 'both',
    selected_pose_ids: [],
    selected_reel_ids: [],
    status: 'pending',
    expires_at,
    created_at: new Date(timestamp).toISOString(),
  };

  const updated = [session, ...current];
  saveClientSelectionsDB(updated);

  // Cloud sync to Supabase (if table exists)
  try {
    supabase.from('snap_client_selections').upsert([{
      id: session.id,
      token: session.token,
      client_name: session.client_name,
      client_phone: session.client_phone || null,
      event_type: session.event_type,
      event_date: session.event_date || null,
      notes_for_client: session.notes_for_client || null,
      content_mode: session.content_mode || 'both',
      selected_pose_ids: session.selected_pose_ids,
      selected_reel_ids: session.selected_reel_ids,
      status: session.status,
      expires_at: session.expires_at || null,
      created_at: session.created_at,
    }], { onConflict: 'id' }).then((res) => {
      if (res?.error) console.info('Supabase client selections sync notice:', res.error.message);
    });
  } catch (e) {
    console.warn('Supabase client selection upsert notice:', e);
  }

  return session;
}

// --- GET SELECTION BY TOKEN (LOCAL) ---

export function getClientSelectionByToken(token: string): ClientSelectionSession | null {
  if (!token) return null;
  const list = getClientSelectionsDB();
  const found = list.find(s => s.token === token || s.id === token);
  if (found) {
    if (found.expires_at && found.status === 'pending') {
      const expTime = new Date(found.expires_at).getTime();
      if (Date.now() > expTime) {
        return { ...found, status: 'expired' };
      }
    }
    return found;
  }
  return null;
}

// --- FETCH FROM CLOUD (SUPABASE) ---

export async function fetchClientSelectionByTokenCloud(token: string): Promise<ClientSelectionSession | null> {
  try {
    const { data, error } = await supabase
      .from('snap_client_selections')
      .select('*')
      .or(`token.eq.${token},id.eq.${token}`)
      .maybeSingle();

    if (!error && data) {
      const mapped: ClientSelectionSession = {
        id: data.id,
        token: data.token,
        client_name: data.client_name,
        client_phone: data.client_phone || undefined,
        event_type: data.event_type || 'General',
        event_date: data.event_date || undefined,
        notes_for_client: data.notes_for_client || undefined,
        client_notes: data.client_notes || undefined,
        content_mode: data.content_mode || 'both',
        selected_pose_ids: data.selected_pose_ids || [],
        selected_reel_ids: data.selected_reel_ids || [],
        status: data.status || 'pending',
        expires_at: data.expires_at || undefined,
        created_at: data.created_at || new Date().toISOString(),
        submitted_at: data.submitted_at || undefined,
      };

      const current = getClientSelectionsDB();
      const filtered = current.filter(s => s.id !== mapped.id && s.token !== mapped.token);
      saveClientSelectionsDB([mapped, ...filtered]);
      return mapped;
    }
  } catch (e) {
    console.warn('fetchClientSelectionByTokenCloud error:', e);
  }

  return getClientSelectionByToken(token);
}

// --- FETCH ALL CLOUD SESSIONS FOR ADMIN ---

export async function fetchClientSelectionsCloud(): Promise<ClientSelectionSession[]> {
  try {
    const { data, error } = await supabase
      .from('snap_client_selections')
      .select('*')
      .order('created_at', { ascending: false });

    if (!error && data && data.length > 0) {
      const cloudList: ClientSelectionSession[] = data.map((d: any) => ({
        id: d.id,
        token: d.token,
        client_name: d.client_name,
        client_phone: d.client_phone || undefined,
        event_type: d.event_type || 'General',
        event_date: d.event_date || undefined,
        notes_for_client: d.notes_for_client || undefined,
        client_notes: d.client_notes || undefined,
        content_mode: d.content_mode || 'both',
        selected_pose_ids: d.selected_pose_ids || [],
        selected_reel_ids: d.selected_reel_ids || [],
        status: d.status || 'pending',
        expires_at: d.expires_at || undefined,
        created_at: d.created_at || new Date().toISOString(),
        submitted_at: d.submitted_at || undefined,
      }));

      // Merge with local DB
      const local = getClientSelectionsDB();
      const localMap = new Map(local.map(item => [item.id, item]));

      for (const c of cloudList) {
        localMap.set(c.id, c);
      }

      const merged = Array.from(localMap.values());
      saveClientSelectionsDB(merged);
      return merged;
    }
  } catch {}

  return getClientSelectionsDB();
}

// --- REALTIME LIVE SUBSCRIPTION FOR ADMIN ---

export function subscribeToClientSelections(onUpdate: () => void): () => void {
  try {
    const channelName = `snap_client_sel_rt_${Date.now()}_${Math.random().toString(36).substring(7)}`;
    const channel = supabase
      .channel(channelName)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'snap_client_selections' },
        () => {
          onUpdate();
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

// --- LIVE SELECTION SYNC (WHILE CLIENT PICKS POSES/REELS) ---

export async function syncLiveSelectionCloud(
  token: string, 
  selectedPoseIds: string[], 
  selectedReelIds: string[]
): Promise<void> {
  try {
    await supabase
      .from('snap_client_selections')
      .update({
        selected_pose_ids: Array.from(new Set(selectedPoseIds)),
        selected_reel_ids: Array.from(new Set(selectedReelIds)),
      })
      .or(`token.eq.${token},id.eq.${token}`);
  } catch (e) {
    console.warn('Live selection sync notice:', e);
  }
}

// --- SUBMIT CLIENT SELECTION (CLOUD + LOCAL) ---

export async function submitClientSelectionCloud(
  token: string, 
  selectedPoseIds: string[], 
  selectedReelIds: string[], 
  clientNotes?: string
): Promise<boolean> {
  const now = new Date().toISOString();
  try {
    const { error } = await supabase
      .from('snap_client_selections')
      .update({
        selected_pose_ids: Array.from(new Set(selectedPoseIds)),
        selected_reel_ids: Array.from(new Set(selectedReelIds)),
        client_notes: clientNotes?.trim() || null,
        status: 'submitted',
        submitted_at: now,
      })
      .or(`token.eq.${token},id.eq.${token}`);

    if (error) {
      console.warn('Supabase submit update error:', error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.error('Submit cloud exception:', e);
    return false;
  }
}

export function submitClientSelection(
  token: string, 
  selectedPoseIds: string[], 
  selectedReelIds: string[], 
  clientNotes?: string
): ClientSelectionSession | null {
  const list = getClientSelectionsDB();
  const target = list.find(s => s.token === token || s.id === token);
  if (!target) return null;

  const now = new Date().toISOString();
  const updatedSession: ClientSelectionSession = {
    ...target,
    selected_pose_ids: Array.from(new Set(selectedPoseIds)),
    selected_reel_ids: Array.from(new Set(selectedReelIds)),
    client_notes: clientNotes?.trim() || target.client_notes,
    status: 'submitted',
    submitted_at: now,
  };

  const updatedList = list.map(s => (s.id === target.id ? updatedSession : s));
  saveClientSelectionsDB(updatedList);

  // Cloud sync to Supabase
  submitClientSelectionCloud(token, selectedPoseIds, selectedReelIds, clientNotes);

  return updatedSession;
}

// --- DELETE CLIENT SELECTION ---

export function deleteClientSelectionDB(id: string): ClientSelectionSession[] {
  const current = getClientSelectionsDB();
  const updated = current.filter(s => s.id !== id && s.token !== id);
  saveClientSelectionsDB(updated);

  try {
    supabase.from('snap_client_selections').delete().or(`id.eq.${id},token.eq.${id}`).then((res) => {
      if (res?.error) console.info('Supabase delete client selection notice:', res.error.message);
    });
  } catch {}

  return updated;
}

// --- LINK GENERATION HELPERS (CLEAN & SHORT URL) ---

export function generateClientShareUrl(session: ClientSelectionSession, originUrl = '', includePayload = false): string {
  const host = originUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  if (includePayload) {
    const encoded = encodeSessionPayload(session);
    return `${host}/select/${session.token}?d=${encoded}`;
  }
  // Short clean URL for clients (100% reliable on WhatsApp & fast to load)
  return `${host}/select/${session.token}`;
}

export function generateAdminImportUrl(session: ClientSelectionSession, originUrl = ''): string {
  const host = originUrl || (typeof window !== 'undefined' ? window.location.origin : '');
  const encoded = encodeSubmissionPayload(session);
  return `${host}/admin/client-selections?import=${encoded}`;
}

// --- WHATSAPP TEXT GENERATORS ---

export function generateWhatsAppShareText(session: ClientSelectionSession, originUrl = ''): string {
  const shareUrl = generateClientShareUrl(session, originUrl);
  const eventMsg = session.event_type && session.event_type !== 'All' ? `for your ${session.event_type}` : '';
  const dateMsg = session.event_date ? ` (${session.event_date})` : '';

  let modeTitle = 'posing & trending reels';
  let modeEmoji = '📸🔥';
  if (session.content_mode === 'reels_only') {
    modeTitle = 'trending reels';
    modeEmoji = '🔥🎬';
  } else if (session.content_mode === 'poses_only') {
    modeTitle = 'wedding poses';
    modeEmoji = '📸✨';
  }

  let message = `Assalam-o-Alaikum ${session.client_name}! ${modeEmoji}\n\n`;
  message += `Here is your customized ${modeTitle} selection link ${eventMsg}${dateMsg}:\n`;
  message += `🔗 ${shareUrl}\n\n`;

  if (session.notes_for_client) {
    message += `📝 Note: "${session.notes_for_client}"\n\n`;
  } else if (session.content_mode === 'reels_only') {
    message += `Please open the link to watch and select your favorite cinematic reels. Our team will follow your chosen video styles during the shoot!\n\n`;
  } else if (session.content_mode === 'poses_only') {
    message += `Please open the link to select your favorite poses. Our photography team will follow your chosen styles during the shoot!\n\n`;
  } else {
    message += `Please open the link to select your favorite poses and reels. Our photography team will follow your chosen styles during the shoot!\n\n`;
  }

  if (session.expires_at) {
    const formattedDate = new Date(session.expires_at).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    message += `⏳ Link valid until: ${formattedDate}\n\n`;
  }

  message += `Thank you! — Snap Photography Team`;
  return message;
}

export function generateWhatsAppSubmissionSummary(session: ClientSelectionSession, originUrl = ''): string {
  const importUrl = generateAdminImportUrl(session, originUrl);

  let titleHeader = 'Client Selection Submitted!';
  if (session.content_mode === 'reels_only') {
    titleHeader = 'Client Reels Selection Submitted!';
  } else if (session.content_mode === 'poses_only') {
    titleHeader = 'Client Poses Selection Submitted!';
  }

  let summary = `📸 *${titleHeader}* ✨\n\n`;
  summary += `👤 Client: *${session.client_name}*\n`;
  if (session.client_phone) summary += `📞 Phone: ${session.client_phone}\n`;
  summary += `🎉 Event: *${session.event_type}* ${session.event_date ? `(${session.event_date})` : ''}\n`;
  if (session.content_mode !== 'reels_only') {
    summary += `📷 Poses Selected: *${session.selected_pose_ids.length}*\n`;
  }
  if (session.content_mode !== 'poses_only') {
    summary += `🔥 Reels Selected: *${session.selected_reel_ids.length}*\n\n`;
  }

  if (session.client_notes) {
    summary += `💬 Client Notes: "${session.client_notes}"\n\n`;
  }

  summary += `👉 Studio 1-Click Review & Import:\n${importUrl}\n`;
  return summary;
}
