// anon / publishable key 本來就是給前端用的；真正的保護是資料庫端的同步碼檢查（見 supabase.sql）。
// 不要把 service_role / secret key 放進這裡。
window.VOCAB_SYNC_CONFIG = {
  supabaseUrl: "https://lubrgrcsqswfaqcefjdf.supabase.co",
  supabaseAnonKey: "sb_publishable_0Keecf5zaC2QWmunzYTxQA_LD7fg-9C"
};
