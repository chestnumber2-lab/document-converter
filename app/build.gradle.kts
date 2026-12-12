plugins {
    id("com.android.application")
}

android {
    namespace = "com.docconvert.offline"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.docconvert.offline"
        minSdk = 29          // Android 10 and newer
        targetSdk = 34      // 34 keeps the classic status bar layout (no edge-to-edge)
        // CI build number -> each GitHub build installs as an update of the previous one
        val run = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionCode = run
        versionName = "1.0.$run"
    }

    // Optional permanent signing key (GitHub secrets -> app/release.jks). Without it a debug key is used.
    val releaseKeystore = file("release.jks")
    signingConfigs {
        create("release") {
            if (releaseKeystore.exists()) {
                storeFile = releaseKeystore
                storePassword = System.getenv("KEYSTORE_PASSWORD")
                keyAlias = System.getenv("KEY_ALIAS") ?: "docconvert"
                keyPassword = System.getenv("KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (releaseKeystore.exists()) signingConfigs.getByName("release")
                            else signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    androidResources {
        // these are already compressed; storing them as-is makes the app start faster
        noCompress += listOf("wasm", "gz", "png")
    }
}

dependencies {
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.core:core:1.13.1")
}
