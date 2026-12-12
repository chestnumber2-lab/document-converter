# DocConvert – offline document converter (Android)

PDF ↔ Word, Image → Word/PDF/Excel with OCR (English + Hindi), Excel → Word/PDF, Word → Excel,
Extract pages, Merge PDFs, Searchable PDF, PDF → Images – **all on the phone, no internet permission.**

## Get the APK
Open **[Releases](../../releases/latest)** and download `DocConvert-1.0.x.apk`, then install it on an
Android 10+ phone (allow "Install unknown apps"). Every push to `main` builds a new release automatically
(see the *Actions* tab).

## Use on the phone
- Pick files from storage / WhatsApp / Downloads, or take a photo with the camera (image tools).
- **Share → DocConvert** from Files, WhatsApp, Gmail or Gallery to open a file directly.
- Results are saved to **Downloads/DocConvert** – tap **Open** to view.
- Word → PDF / Excel → PDF open Android's print screen: choose **Save as PDF**.

## Build it yourself
Open this folder in Android Studio → **Build → Build APK(s)**. Details: see the build section below.

---
## Build the APK

You need a PC **with internet** for the first build, because Android Studio downloads Gradle and the Android libraries.

1. Unzip, then in Android Studio choose **File → Open** and select the `DocConvertAndroid` folder (the one containing `settings.gradle.kts`).
2. Wait for **Gradle sync** to finish, which takes a few minutes the first time.
   - If Android Studio offers to **upgrade the Android Gradle Plugin**, you can accept. The project uses AGP 8.7.3 and Gradle 8.9.
   - If it asks for a JDK, use the bundled one under Settings → Build Tools → Gradle → Gradle JDK.
3. Choose **Build → Build App Bundle(s) / APK(s) → Build APK(s)**.
4. Click **locate** in the notification. The file is `app/build/outputs/apk/debug/app-debug.apk`, about 30 MB.
5. Copy it to the phone, open it, and allow **Install unknown apps** when Android asks.

For a release APK that you'll share with colleagues, choose **Build → Generate Signed App Bundle / APK → APK**, create a keystore, and keep that keystore safe, because future updates must be signed with the same key.

## How it works on the phone

| Action | What happens |
|---|---|
| Choose files | Pick from phone storage, Downloads, WhatsApp documents or Google Drive (if synced). For image tools you can also **take a photo with the camera**. |
| Share to DocConvert | In Files, WhatsApp, Gmail or Gallery, choose **Share → DocConvert** on a PDF, image, .docx or .xlsx. The app opens with the file loaded and a matching tool selected. |
| Converted files | Saved to **Downloads/DocConvert/**. Tap **Open** to view the file in Word, a PDF viewer and so on. |
| Word → PDF, Excel → PDF | Android's print screen opens. Choose **Save as PDF** at the top and tap the PDF button. |
| OCR (images, scans) | English and Hindi are built in, so nothing is downloaded. Expect about 5–15 s per page on a mid-range phone. |

## Project layout

```
app/src/main/java/com/docconvert/offline/MainActivity.java
    WebView + local asset server (appassets.androidplatform.net), file picker and camera,
    saving to Downloads (MediaStore), printing, and "Share to" handling
app/src/main/assets/app/      the DocConvert web app (same as the web edition, plus Android hooks)
app/src/main/AndroidManifest.xml   share/open intent filters, FileProvider for the camera
app/src/main/res/             icon, theme, strings
```

To update the converter later, replace the contents of `app/src/main/assets/app/` and rebuild. Keep the Android hooks in `js/app.js` (`androidSave`, `receiveShared`) and `js/office.js` (`printHtml`).

## Limits

- Android 10 or newer.
- Very large PDFs (over 100 pages) or very high-resolution photos may run out of memory on low-end phones. Split them first with Extract Pages.
- Old `.doc` files and PowerPoint are not supported. Save a .doc as .docx first.
