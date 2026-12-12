// Kitty & Sam — client configuration.
// The Supabase publishable key is a public key: it is safe to ship in the
// page. Access to a couple's space is controlled by the space's long random
// secret (see supabase/schema.sql), not by this key.
export const CONFIG = {
  supabaseUrl: 'https://dzavisvtpmkzwwfhwurd.supabase.co',
  supabasePublishableKey: 'sb_publishable_XUHylaW9L2Ll8Ye4FPaAbg_va-GTrkU',
  // Web Push VAPID public key (the private half lives only in Supabase
  // Edge Function secrets — see SETUP-SECRETS.md, never commit it here).
  vapidPublicKey: 'BFm7IA9vw2lP1OgLlZKam-KmqrxhFSd-Eak2Qqk008OS4gSW8CXncJ9j2IkjhHQNwCPcBmPEVtrskAwDDaCNhww',
  pushFunctionName: 'ks-send-push',
};
