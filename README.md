# 🍿 Watch Party — Arkadaşlarla birlikte film izle

Arkadaşlarınla aynı odaya girip **aynı anda, senkronize** video izlediğin küçük bir platform.
Biri durdurursa herkeste durur, biri ileri sararsa herkes oraya atlar; yanında sohbet ve emoji tepkileri var.

![Ekran görüntüsü](docs/ekran-goruntusu.png)

## Özellikler

- **Oda sistemi:** Tek tıkla oda oluştur, davet linkini (`/r/<kod>`) arkadaşlarına gönder. Üye olmak gerekmez.
- **Senkron oynatma:** Oynat / durdur / sar herkese anında yansır. Geç katılan kişi filmin o anki yerinden başlar.
- **Kayma düzeltme:** Herkesin oynatıcısı sürekli kontrol edilir; küçük farklar oynatma hızı hafifçe değiştirilerek
  fark ettirmeden kapatılır, büyük farklarda doğrudan doğru saniyeye atlanır. Tipik fark < 300 ms.
- **4 video kaynağı:**
  - **YouTube** linki
  - **Doğrudan video linki** (`.mp4`, `.webm`, `.m3u8` HLS yayını)
  - **Yerel dosya:** Herkes aynı filmin kendi kopyasını seçer, sadece oynatma senkronize edilir.
    Dosya hiçbir yere yüklenmez → sunucu masrafı yok, kalite kaybı yok.
  - **📡 Canlı paylaşım:** Dosya sadece sende var; sen oynatırsın, görüntü ve ses arkadaşlarına doğrudan
    (WebRTC) gider. Kimsenin dosya seçmesi gerekmez. ([Nasıl çalışır?](#canlı-paylaşım-dosya-sadece-bende))
- **Paylaşılan altyazı:** Biri **📄 Altyazı yükle** ile `.srt` / `.vtt` yükler, odadaki **herkeste otomatik açılır** — sonradan katılanlar
  ve sayfayı yenileyenler dahil. İsteyen sadece kendi ekranında gizleyebilir. Türkçe karakterli
  (Windows-1254) SRT'ler de doğru açılır. Video değişince altyazı kalkar. YouTube'da oynatıcının kendi CC'si kullanılır.
- **Otomatik altyazı (OpenSubtitles):** Video açılınca adına ve dosyanın parmak izine göre **Türkçe** altyazı
  otomatik bulunur ve herkese yüklenir. Beğenmezsen **🔎 Altyazı bul** ile listeden başkasını seç ya da dili değiştir.
  ([Kurulum](#otomatik-altyazı-opensubtitles))
- **⏱ Altyazı zamanlaması:** Altyazı konuşmayla uyuşmuyorsa ±0.5 / ±5 sn düğmeleriyle ya da "duyduğun repliği seç"
  ile herkes için düzelt; ilerledikçe kayıyorsa (FPS farkı) o da otomatik düzeltilir.
  ([Nasıl?](#altyazı-konuşmayla-uyuşmuyorsa))
- **Kendi oynatıcı kontrollerimiz:** Her tarayıcıda (Firefox dahil) aynı görünen kontrol çubuğu: oynat/durdur,
  ±10 sn, sürüklenebilir zaman çubuğu (üzerine gelince saat, indirilen kısım), ses, altyazı (CC), tam ekran.
  Fare durunca gizlenir; videoya tıklamak oynatır/durdurur, çift tıklamak tam ekran yapar. Altyazı kontrol
  çubuğunun altında kalmaz. (YouTube videolarında YouTube'un kendi kontrolleri kullanılır.)
  **iPhone'da** tam ekran düğmesi videonun kendi tam ekranını açar; altyazı ve zamanlaması orada da görünür
  (sohbet balonları görünmez). YouTube videolarında iPhone'da YouTube'un kendi tam ekran düğmesi kullanılır.
- **📜 Oynatma listesi:** Link ya da birden fazla dosya ekle; video bitince 6 sn geri sayımla sıradaki açılır. Birden
  fazla bölüm seçersen doğru sırada (2 < 10) dizilir. Canlı paylaşılacak dosyalar da listeye girer.
- **🎙️ Sesli sohbet:** Odadakiler doğrudan (WebRTC) konuşur, en fazla 8 kişi. Kulaklık önerilir.
- **🔐 Oda şifresi ve 🚪 çıkarma:** Oda sahibi şifre koyabilir, birini odadan çıkarabilir.
- **🎞️ Dosyadaki altyazılar:** MKV'nin içindeki metin altyazılar (SRT, ASS) listelenir, tek tıkla herkese yüklenir.
- **📱 Telefon:** İzlerken ekran kapanmaz; "Ana ekrana ekle" ile uygulama gibi açılır.
- **Sohbet + emoji tepkileri**, tam ekranda da balon olarak görünür; tam ekrandayken <kbd>Enter</kbd> ile yazılır.
- **Oda sahibi (👑) kontrolleri:** "Sadece ben kontrol edeyim" modu, sahipliği başkasına devretme.
  Sahip sayfayı yenilerse yetkisini kaybetmez.
- **İzleyen durumu:** Listede herkesin durumu görünür: ✓ hazır, ⏳ yükleniyor, 🐢 takılıyor / geride,
  📁 dosyasını seçmedi, 🔇 ses çalmıyor… Oynat'a basmadan önce kimin hazır olduğunu görürsün.
- **Yavaş olanı bekle:** Birinin videosu takılırsa oda otomatik durur, o yüklenince herkes kaldığı yerden devam eder
  (en fazla 20 sn beklenir, sonra onsuz devam edilir). ⚙️ Ayarlar'dan kapatılabilir.
- **Sunucu yeniden başlarsa film kaldığı yerden sürer:** Render uyuyup uyanırsa ya da yeni sürüm yüklenirse,
  izleyenlerin tarayıcısı odayı (video, konum, altyazı, liste, sohbet, şifre, sahiplik ve ayarlar) otomatik geri kurar;
  oynatıcı yeniden yüklenmez.
- **🔊 Ses düzeltici:** Film dosyalarındaki AC3 / E-AC3 (DDP5.1) / DTS / TrueHD ses Chrome ve Firefox'ta çalmaz,
  video sessiz oynar. Link ile açılan videolarda sunucu bunu fark edip **sesi AAC'ye çevirir** ve videoya kilitli
  çaldırır; film beklemeden başlar. **Yerel dosyalarda ve canlı paylaşımda** aynı işi tarayıcın yapar. ([Ayrıntılar](#videonun-sesi-çıkmıyorsa))
- **"Ses çalınamıyor" uyarısı:** Video sessiz oynuyorsa (MKV'lerdeki AC3/DTS ses tarayıcıda çalmaz) nedenini ve
  çözümünü söyler.
- **Kaldığın yerden devam:** Bir filmi/bölümü yeniden açınca "Kaldığın yer: 34:12 — devam et" önerilir.
- **Kişisel ayarlar (⚙️):** Altyazı boyutu, ses seviyesi hatırlanır, klavye kısayolları
  (<kbd>Boşluk</kbd>/<kbd>K</kbd> oynat-durdur, <kbd>←</kbd><kbd>→</kbd> 10 sn, <kbd>F</kbd> tam ekran,
  <kbd>M</kbd> ses, <kbd>C</kbd> altyazı, tam ekranda <kbd>Enter</kbd> sohbet).

## Hızlı başlangıç

Gereken: [Node.js](https://nodejs.org) 22 veya üstü.

```bash
npm install
```

```bash
npm start
```

Tarayıcıda `http://localhost:3000` adresini aç → adını yaz → **Yeni oda oluştur** → **🔗 Davet linki** ile linki arkadaşlarına gönder.

## Otomatik altyazı (OpenSubtitles)

Bu özellik isteğe bağlıdır; ayarlanmazsa uygulama altyazısız (elle yükleme ile) çalışmaya devam eder.

1. [opensubtitles.com](https://www.opensubtitles.com)'da ücretsiz bir hesap aç.
2. [opensubtitles.com/consumers](https://www.opensubtitles.com/consumers) sayfasından yeni bir *API consumer*
   oluştur ve **API anahtarını** kopyala.
3. Proje klasöründe `.env.example` dosyasını `.env` adıyla kopyala ve doldur:

   ```
   OPENSUBTITLES_API_KEY=api-anahtarın
   OPENSUBTITLES_USERNAME=kullanıcı-adın
   OPENSUBTITLES_PASSWORD=şifren
   SUBTITLE_LANGUAGE=tr
   ```

   Kullanıcı adı/şifre isteğe bağlı görünse de **önerilir**: altyazı indirmek için giriş gerekebilir ve günlük
   indirme hakkını artırır. (`.env` dosyası git'e eklenmez.)
4. `npm start` — açılışta şu iki satırı görmelisin (Render'da: *Logs* sekmesi):

   ```
   💬 OpenSubtitles otomatik altyazı açık — varsayılan dil: tr, hesapla
   ✅ OpenSubtitles bağlantı testi: API anahtarı geçerli, "…" hesabıyla giriş başarılı
   ```

   `❌ … bağlantı testi başarısız` görürsen yanındaki mesaj sorunu söyler (yanlış anahtar, yanlış şifre vb.).
   Sitenin `/healthz` adresi de durumu gösterir (`"opensubtitles": {"enabled": true, …}`); gizli bilgi içermez.

Render'da: servis sayfası → *Environment* → aynı değişkenleri ekle (`render.yaml` bunları zaten soruyor).

**Nasıl seçiyor?** Video açılınca odanın dilinde (varsayılan **Türkçe**) aranır ve sonuçlar şu sırayla değerlendirilir:

1. ✓ **Dosyanla birebir** — yerel dosyanın parmak izi (OpenSubtitles hash'i) tutan altyazı: zamanlaması kesin uyar.
   Parmak izi tarayıcıda dosyanın sadece ilk ve son 64 KB'ı okunarak hesaplanır, dosya hiçbir yere gönderilmez.
2. İnsan çevirisi (makine/yapay zekâ çevirileri en sona atılır)
3. Sürüm adı dosya adına en çok benzeyen (ör. aynı `1080p.WEB-DL-GRUP`)
4. En çok indirilen

Diğer ayrıntılar:

- **🔎 Altyazı bul** penceresinde dili değiştirirsen o dil odanın varsayılanı olur (sonraki videolar o dilde aranır).
- Dizi bölümlerinde (`S01E02`) sadece doğru sezon/bölümün altyazıları seçilir.
- Elle yüklenmiş bir altyazı, otomatik aramayla ezilmez.
- `index.m3u8` gibi anlamsız link adlarında otomatik arama yapılmaz; pencereden film adını yazarak arayabilirsin.
- OpenSubtitles'ın **günlük indirme sınırı** vardır (hesap türüne göre değişir; ücretsiz hesapta düşüktür).
  Kalan hak arama penceresinde gösterilir. Aynı altyazıyı tekrar seçmek hak harcamaz (sunucu yeniden başlayana kadar).

## Anime altyazıları

Anime dosyaları genelde fansub adlandırmasıyla gelir ve OpenSubtitles bunları doğrudan tanımaz. Otomatik altyazı
bunun için ayrıca şunları yapar:

- **Ad çözme:** `[SubsPlease] Sousou no Frieren - 05 (1080p) [ABCD1234].mkv` → "Sousou no Frieren", 5. bölüm.
  `S2 - 05`, `2nd Season`, `(Season 3)`, `11v2`, `Episode 120`, `E1071`, `3. Sezon 12. Bölüm` de tanınır.
- **Japonca ad → İngilizce ad:** OpenSubtitles'ta bulunamazsa [AniList](https://anilist.co)'ten (ücretsiz, anahtar
  gerekmez) İngilizce adı öğrenip onunla arar: "Sousou no Frieren" → "Frieren: Beyond Journey's End".
- **Baştan sona numaralı bölümler:** "Jujutsu Kaisen - 25" gibi adlarda, devam sezonunun adında sezon açıkça
  yazıyorsa ("2nd Season", "Season 3 Part 2") bölüm sezon/bölüme çevrilir (2. sezon 1. bölüm). Sezon
  anlaşılamazsa tahmin edilmez.
- **Yanlış sezon koruması:** Aynı bölüm numarası birden fazla sezonda varsa altyazı otomatik eklenmez; sohbette
  yazar ve "🔎 Altyazı bul" listesinde sezonlar (S1E3, S3E3) görünür.
- **Son çare:** Bölüm bilgisi girilmeden yüklenmiş altyazılarda sürüm adındaki bölüm numarasına bakılır
  ("[Grup] One Piece - 1071").
- **Türkçesi yoksa** İngilizce altyazı olup olmadığı söylenir; "🔎 Altyazı bul"da dili İngilizce seçip eklenebilir.

Elle aramada arama kutusu `Jujutsu Kaisen S02E01` ya da `Sousou no Frieren - 05` biçiminde dolar; bölüm kısmını
silerseniz dizinin bütün altyazıları listelenir. AniList'i kapatmak için `ANILIST=0`.

## Videonun sesi çıkmıyorsa

Film dosyalarında (özellikle MKV) ses çoğunlukla **AC3, E-AC3 ("DDP5.1"), DTS ya da TrueHD** biçimindedir;
Chrome ve Firefox bunları çalamaz, görüntü gelir ama ses gelmez.

**Link ile açılan videolarda bu otomatik çözülür:**

1. Video açılınca sunucu dosyanın sadece başını okuyup ses biçimine bakar (sohbette "🔊 Bu videonun sesi (EAC3)
   tarayıcılarda çalmıyor; sunucu sesi çeviriyor" yazar).
2. Sunucu **sadece sesi** AAC'ye çevirir (görüntüye dokunmaz, görüntü yine doğrudan linkten gelir) ve parça parça
   yayınlar. Film beklemeden başlar; çevrilen ses videoya kilitli çalar (ölçülen dudak senkronu ~10-50 ms).
3. Durum satırında ilerleme görünür: `🔊 ses sunucuda çevriliyor: %37` → `🔊 ses düzeltildi (EAC3 → AAC)`.
4. Henüz çevrilmemiş bir yere atlanırsa o kısım **sessiz** oynar ve "🔇 bu kısmın sesi hazırlanıyor" yazar;
   oda durmaz, çeviri yetişince ses kendiliğinden gelir.

Bilinmesi gerekenler:

- **Hız:** Çeviri gerçek zamanın ~50 katı hızında yapılabiliyor (tam bir işlemci çekirdeğiyle). Render'ın
  ücretsiz planında işlemcinin onda biri olduğu için ~5 katı: film baştan izlenirken hep önde gider, ama ilk
  dakikalarda filmin çok ilerisine atlanırsa o kısmın sesi birkaç dakika gecikebilir. Aynı film ikinci kez
  açılınca yeniden çevrilmez (sunucu yeniden başlayana kadar).
- **ffmpeg:** `npm install` ile `ffmpeg-static` paketi ffmpeg'i otomatik getirir. Açılışta
  `🔊 Ses düzeltici açık (ffmpeg …)` yazmalı; `/healthz` adresinde `audioFix.enabled` görünür.
  Kapatmak için `AUDIOFIX=0`; başka bir ffmpeg kullanmak için `FFMPEG_PATH=/yol/ffmpeg`.
- **Link geçidi:** ffmpeg linki kendisi açmaz; Node linki açıp (https, yönlendirmeler dahil) ffmpeg'e sunucunun
  içinden aktarır. Sebebi: npm'deki hazır ffmpeg paketi alan adı çözemez ve `https://site.com/...` gibi linklerde
  sessizce çöker.
- **Güvenlik:** Sunucu linki kendisi açtığı için özel/iç ağ adreslerine giden linkler (ör. `192.168.x.x`,
  `localhost`) reddedilir; bu kontrol her yönlendirmede ve her bağlantıda yapılır.
- **Ses kontrol edilemezse** sebebi sohbete yazılır (ör. "Video sunucusu erişimi reddetti (403)", "Link videoya
  değil bir web sayfasına gidiyor"). Ayrıntı sunucu günlüğünde `🔊 Ses kontrolü başarısız: …` satırında ve
  `/healthz` adresinde `audioFix.lastCheck` altında görünür (linkin kendisi yazılmaz).

**Yerel dosyalarda ve canlı paylaşımda** dosya sunucuya gitmediği için sesi **tarayıcın** çevirir (ffmpeg.wasm):

- Dosya açılınca ses biçimine bakılır; tarayıcı çalamıyorsa izlenen yerin çevresi 30 saniyelik parçalarla çevrilir.
  Bilgisayarda bir parça genelde 1-2 saniye sürer, film beklemeden başlar.
- Düzeltici ilk seferde bir kez iner (~12 MB) ve tarayıcıda saklanır. Dosyan hiçbir yere gönderilmez.
- Canlı paylaşımda düzeltilen ses izleyicilere de gider.
- Chrome, Edge ve Firefox'ta (bilgisayar) çalışır. Çok eski ya da yavaş cihazda ses geriden gelirse aşağıdaki ffmpeg
  komutuyla dosyayı bir kez çevirmek daha rahattır.

## Altyazı konuşmayla uyuşmuyorsa

Altyazı başka bir sürüm (farklı açılış/logo, farklı kare hızı) için hazırlanmışsa kayar. **⏱ Zamanlama** düğmesi
(altyazı yüklüyken görünür) ile düzeltilir; ayar odadaki herkese uygulanır ve sonradan katılanlara da gider.

- **Hep aynı miktarda kayıksa:** Altyazı konuşmadan **önce** çıkıyorsa **+**, **sonra** çıkıyorsa **−** düğmelerine bas.
- **En hassası:** Bir replik başladığı anda videoyu durdur, pencerede o repliğe tıkla. Kayma tam olarak hesaplanır.
- **Başta uyup ilerledikçe kayıyorsa** (ör. altyazı 23.976 fps, video 25 fps için): filmin en az 5 dakika ilerisinde
  aynı şeyi bir kez daha yap. İki nokta arasındaki farktan FPS dönüşümü (23.976↔25, 24↔25, 23.976↔24) bulunur ve
  uygulanır. Fark bilinen bir FPS dönüşümüne uymuyorsa (ör. sürümler arası kesilmiş sahne) sadece kaydırma yapılır.
- **Sıfırla** ile orijinal zamanlamaya dönülür. Yeni altyazı yüklenince zamanlama da sıfırlanır.

> İpucu: Kaymanın en kesin çözümü doğru altyazı. Filmi **📁 Dosya** ile açarsan otomatik arama dosyanın parmak izini
> kullanır; "✓ dosyanla birebir" işaretli altyazılar zaten uyumludur.

## Arkadaşların internetten nasıl bağlanacak?

`localhost` sadece senin bilgisayarında çalışır. Arkadaşlarının da girebilmesi için iki yol var:

### 1) En hızlısı: kendi bilgisayarından Cloudflare Tunnel (ücretsiz, hesap gerekmez)

Uygulamayı `npm start` ile çalıştırırken ikinci bir terminalde
([cloudflared'i indir](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)):

```bash
cloudflared tunnel --url http://localhost:3000
```

Sana `https://xxxx.trycloudflare.com` gibi bir adres verir; arkadaşlarına bunu gönder.
Bilgisayarın açık olduğu sürece çalışır. (Alternatif: `ngrok http 3000`.)

### 2) Kalıcı: bir sunucuya kur

- **Render.com (ücretsiz):** Repoyu GitHub'a koy → Render'da *New + → Blueprint* → bu repoyu seç.
  `render.yaml` hazır. (Ücretsiz planda 15 dk kimse girmezse uyur, ilk açılış ~1 dk sürebilir.)
- **Railway / Fly.io / kendi VPS'in:** Hazır `Dockerfile` var:

  ```bash
  docker build -t watch-party .
  ```

  ```bash
  docker run -d -p 3000:3000 --restart unless-stopped watch-party
  ```

> Odalar sunucu belleğinde tutulur; uygulamayı **tek kopya (instance)** olarak çalıştır.
> Sunucu yeniden başlarsa (Render'ın uyuması, yeni sürüm) odadakilerin tarayıcısı odayı otomatik geri kurar;
> herkes aynı anda çıkmışsa oda sıfırlanır.

## Hangi videoyu nasıl izleriz?

| Kaynak | Ne zaman? | Not |
| --- | --- | --- |
| **Yerel dosya** | Film/dizi izlemek için en iyisi | Herkeste aynı dosya olmalı. Kimseye yükleme yapılmaz. |
| **📡 Canlı paylaşım** | Dosya sadece birinde varsa | Video paylaşanın internetinden gider; kalite onun yükleme hızına bağlı. [Ayrıntılar](#canlı-paylaşım-dosya-sadece-bende) |
| **Doğrudan link** | Videonun `.mp4`/`.webm`/`.m3u8` linki varsa | Sayfa linki değil, dosyanın kendisinin linki olmalı. Dropbox paylaşım linkleri otomatik çevrilir. |
| **YouTube** | YouTube videoları | Sahibinin "gömülmeye izin verme" dediği videolar oynamaz. |

**Format ipuçları:**

- En sorunsuz format: **MP4 (H.264 video + AAC ses)**.
- `.mkv` dosyalarında ses genelde AC3/DTS olur ve tarayıcıda **sessiz** oynar. Uygulama bunu
  otomatik düzeltir ([yukarıda](#videonun-sesi-çıkmıyorsa)). İstersen sesi kendin bir kez AAC'ye çevirebilirsin
  (görüntüye dokunmadan, birkaç dakika sürer):

  ```bash
  ffmpeg -i film.mkv -map 0:v:0 -map 0:a:0 -c:v copy -c:a aac -b:a 192k film.mp4
  ```

- **Netflix, Disney+, Prime, BluTV vb.** DRM korumalı olduğu için bu tür bir siteye gömülemez,
  ekran paylaşımında da siyah ekran verir. Bunlar için platformların kendi "birlikte izle" özelliklerini kullanın.

> ⚖️ Telif hakkı korumalı içerikleri izinsiz paylaşmayın. Yerel dosya modunda her kişi kendi kopyasını kullanır;
> uygulama hiçbir video dosyasını barındırmaz veya dağıtmaz.

## Canlı paylaşım (dosya sadece bende)

**📡 Canlı paylaş** ile bilgisayarındaki videoyu seçersin: video senin tarayıcında oynar, görüntü ve ses odadaki
herkese **doğrudan** (WebRTC, tarayıcıdan tarayıcıya) gider. İzleyenlerin dosya seçmesi gerekmez, video sunucuya
yüklenmez.

- **Kontroller ortak:** İzleyenler de oynat / durdur / sar yapabilir (oda sahibi kısıtlamadıysa); istek senin
  oynatıcına gider, görüntü onlara öyle gelir. Altyazı herkeste yayın gecikmesi (~0.1–0.5 sn) hesaba katılarak çizilir.
- **Sen sesini kısarsan** sadece senin hoparlörün kısılır; izleyenlere giden ses etkilenmez.
- **Kalite:** Durum satırından seçilir: 480p (1 Mbit/sn), 720p (2,5 — varsayılan), 1080p (6) ya da orijinal boyut (12).
  Bunlar izleyen başınadır ve **senin yükleme hızından** gider: 720p'de 3 izleyen için ~8 Mbit/sn gerekir. Bağlantı yavaşsa tarayıcı kaliteyi kendiliğinden düşürür.
- **Sekmeyi kapatma:** Yayın senin sekmenden gider. Sayfayı yenilersen "dosyayı tekrar seç" çıkar, seçince kaldığı
  yerden devam eder. Ayrılıp 8 sn içinde dönmezsen video herkeste durdurulur; aynı dosyası olan biri
  **"Dosya bende, ben paylaşayım"** ile yayını devralabilir. Sunucu yeniden başlasa da yayın kesilmez.
- **Tarayıcı:** Paylaşmak için bilgisayarda **Chrome / Edge** (en iyisi) ya da Firefox. İzlemek her tarayıcıda olur
  (telefon dahil). Firefox'tan paylaşırken video durmuşken izleyenlere kare gitmez; oynatınca görüntü gelir.
- **Ses:** Dosyanın sesini tarayıcın çalamıyorsa (MKV'lerde AC3/DTS) ses bilgisayarında çevrilip yayına verilir.
- **Bağlantı kurulamıyorsa:** Tarayıcılar birbirini Google/Cloudflare'in ücretsiz STUN sunucularıyla bulur; çoğu ev
  internetinde yeterlidir. Mobil veri ya da şirket/okul ağlarında doğrudan bağlantı engellenebilir. Bunun için bir
  [TURN sunucusu ekleyin](#bağlantı-kurulamıyorsa-turn).

## Bağlantı kurulamıyorsa: TURN

TURN, iki tarayıcı birbirine doğrudan ulaşamadığında görüntüyü ve sesi aktaran ara sunucudur (canlı paylaşım ve sesli
sohbet için). Bir hesap açıp bilgilerini ortam değişkeni olarak girmeniz gerekir; üç yoldan biri yeterli:

- **Cloudflare:** Panelde *Realtime → TURN* bölümünden bir anahtar oluşturun, `CLOUDFLARE_TURN_KEY_ID` ve
  `CLOUDFLARE_TURN_API_TOKEN` değişkenlerini girin. Tarayıcılara sadece kısa ömürlü şifre gider.
- **Kendi coturn sunucunuz** (`use-auth-secret`): `TURN_URL` ve `TURN_SECRET`.
- **Sabit kullanıcı adı/şifre veren hizmetler** (ör. [Metered](https://www.metered.ca/stun-turn)):

  ```bash
  TURN_URL=turn:turn.ornek.com:3478,turns:turn.ornek.com:5349
  TURN_USERNAME=kullanici
  TURN_CREDENTIAL=sifre
  ```

STUN sunucularını değiştirmek için `RTC_STUN=stun:stun.ornek.com:3478` (`RTC_STUN=0`: kapalı).

## Nasıl çalışıyor?

```
 Tarayıcı (Ali) ──┐                         ┌── Tarayıcı (Banu)
   <video>/YouTube │  Socket.IO (WebSocket) │   <video>/YouTube
                   └──►  Node.js sunucusu ◄──┘
                         oda durumu:
                         { playing, time, updatedAt }
```

1. **Tek doğruluk kaynağı sunucu.** Her oda için `{ oynuyor mu, kaçıncı saniye, ne zaman güncellendi }` tutulur.
   Biri oynat/durdur/sar yaptığında sunucu durumu günceller ve odadaki herkese yayınlar.
2. **Saat senkronizasyonu.** Her istemci NTP benzeri ölçümle sunucu saatiyle arasındaki farkı hesaplar.
   Böylece "video şu an `time + (şimdi − updatedAt)` saniyesinde olmalı" herkeste aynı sonucu verir.
3. **Kayma düzeltme döngüsü.** Her 500 ms'de yerel oynatıcının konumu beklenen konumla karşılaştırılır:
   - < 0.15 sn → dokunma
   - 0.15 – 1.5 sn → oynatma hızını %10'a kadar değiştirerek yumuşakça yakala
   - > 1.5 sn → doğrudan doğru saniyeye atla
4. **Yankı önleme.** Senkronizasyon için yapılan programatik play/pause/seek'ler tekrar sunucuya gönderilmez;
   sadece kullanıcının kendi hareketleri yayınlanır.

## Proje yapısı

```
server.js          Giriş noktası (PORT ortam değişkeni, varsayılan 3000)
src/app.js         Express + Socket.IO: oda olayları, yetki, sahiplik devri
src/rooms.js       Oda modeli ve girdi doğrulama
src/queue.js       Oynatma listesi
src/voice.js       Sesli sohbet: kim katıldı, bağlantı mesajlarını aktarma
src/limits.js      Kötüye kullanım sınırları (oda açma, istek hızı)
src/ice.js         STUN / TURN ayarları
src/web.js         Güvenlik başlıkları, sıkıştırma, dış paket dosyaları
src/opensubtitles.js  OpenSubtitles REST API istemcisi (giriş, arama, indirme, önbellek)
src/subtitles.js   Dosya adı ayrıştırma, altyazı kodlaması/biçimi, en uygun altyazıyı sıralama
src/audiofix.js    Ses düzeltici: ses biçimini algılama, ffmpeg ile AAC'ye çevirme (parça parça HLS), güvenlik
public/index.html  Arayüz
public/js/         Arayüz modülleri (main.js giriş; playback.js senkron, live-share.js canlı paylaşım, queue.js liste,
                   voice.js sesli sohbet, local-audio.js yerel ses düzeltme, media-file.js MKV/MP4 okuyucu…)
public/player.js   Oynatıcı adaptörleri (HTML5 video, HLS, YouTube, canlı paylaşım izleyicisi), altyazı çevirici
public/live.js     Canlı paylaşım: videoyu yakalayıp WebRTC ile gönderme / alma
test/              Sunucu testleri
e2e/               Tarayıcı testleri (gerçek Chromium ile çok kişilik senaryolar)
```

## Test

```bash
npm test
```

Tarayıcı testleri (ilk seferde bir kez `npx playwright install chromium`):

```bash
npm run test:e2e
```

Tek takım: `npm run test:e2e -- liste`. İkisi de her pull request'te GitHub Actions ile çalışır.

## Yol haritası (fikirler)

- 📷 Görüntülü sohbet
- 🗣️ Yerel dosyada ses dili seçme (dublaj / orijinal)
- 🗄️ Redis ile kalıcı odalar ve birden fazla sunucu

## Lisanslar

Uygulamanın kodu MIT. Tarayıcıdaki ses düzeltici [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm) çekirdeği
(`@ffmpeg/core`) **GPL-2.0-or-later** lisanslıdır ve ayrı bir dosya olarak sunulur; değiştirilmeden npm paketinden gelir.
