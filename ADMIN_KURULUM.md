# Yönetici paneli kurulumu

1. **Supabase > SQL Editor**: `supabase-admin.sql` dosyasını bir kez çalıştırın (supabase-schema, supabase-social ve supabase-moderation daha önce çalışmış olmalı). Tekrar çalıştırmak güvenlidir; mevcut şikâyet/engel verilerine dokunmaz.
2. **Render > Environment**: `ADMIN_OWNER_IDS` = kendi Supabase User UID'niz (Authentication > Users). Kaydedip yeniden dağıtın.
3. Dosyaları GitHub'a yükleyin: `admin.js`, `admin.html`, `admin.css`, `admin-app.js`, `supabase-admin.sql`, `server.js`, `moderation.js`, `index.html`, `env.example`.
4. `https://SITENIZ/admin/` adresine gidin, normal site hesabınızla (e-posta+şifre ya da Google) girin. Yalnızca owner/yetkili hesaplar girebilir.
5. Moderatör/Admin eklemek için: **Yönetici İşlemleri > Yetkili ekle** (kişinin Kullanıcı ID'sini Kullanıcılar sayfasından kopyalayın).

## Yetkiler
| | Moderatör | Admin | Owner |
|---|---|---|---|
| Şikâyet inceleme/çözme/reddetme, not | ✔ | ✔ | ✔ |
| Susturma (en çok 7 gün) / kaldırma | ✔ | ✔ | ✔ |
| Uzaklaştırma, kalıcı ban, ban kaldırma, şikâyeti yeniden açma | – | ✔ | ✔ |
| Duyuru, tüm yönetici kayıtları, sistem/çevrimiçi izleme | – | ✔ | ✔ |
| Yetkili ekleme/çıkarma, bakım modu | – | – | ✔ |

Eşit ya da daha yüksek yetkili hesaba ceza verilemez; kimse kendine işlem yapamaz.

## Kritik işlemler
Kalıcı ban, rol değişikliği ve bakım modu: onay penceresi + şifre ile yeniden doğrulama (5 dk geçerli) ister.
