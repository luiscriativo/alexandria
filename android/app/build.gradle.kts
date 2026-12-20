import groovy.json.JsonSlurper
import java.util.Properties

plugins {
    id("com.android.application")
}

// Versão: a mesma dos apps de computador (package.json da raiz). 0.2.3 → versionCode 203
val appVersion: String = (JsonSlurper().parse(rootProject.file("../package.json")) as Map<*, *>)["version"] as String
val versionParts = appVersion.split(".").map { it.takeWhile(Char::isDigit).toIntOrNull() ?: 0 }
val appVersionCode = versionParts[0] * 10000 + versionParts.getOrElse(1) { 0 } * 100 + versionParts.getOrElse(2) { 0 }

// Assinatura do APK de verdade: android/keystore.properties (local, fora do git) ou variáveis de
// ambiente (GitHub Actions). Sem elas, o "release" sai sem assinatura.
val keystoreProps = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun signingValue(prop: String, env: String): String? = keystoreProps.getProperty(prop) ?: System.getenv(env)
val releaseStore = signingValue("storeFile", "ALEXANDRIA_KEYSTORE")

android {
    namespace = "io.github.luiscriativo.alexandria"
    compileSdk = 37

    defaultConfig {
        applicationId = "io.github.luiscriativo.alexandria"
        // Android 8.0: o WebView (as telas) é atualizado pela loja nos aparelhos dessa época em diante
        minSdk = 26
        targetSdk = 36
        versionCode = appVersionCode
        versionName = appVersion
        externalNativeBuild {
            cmake {
                cppFlags += listOf("-std=c++17")
                // O libnode.so usa a libc++ compartilhada: assim ela entra no APK
                arguments += listOf("-DANDROID_STL=c++_shared")
            }
        }
    }

    signingConfigs {
        if (releaseStore != null) {
            create("release") {
                storeFile = rootProject.file(releaseStore)
                storePassword = signingValue("storePassword", "ALEXANDRIA_KEYSTORE_PASSWORD")
                keyAlias = signingValue("keyAlias", "ALEXANDRIA_KEY_ALIAS")
                keyPassword = signingValue("keyPassword", "ALEXANDRIA_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            // Instala ao lado do Alexandria de verdade, para testar sem perder nada
            applicationIdSuffix = ".teste"
            versionNameSuffix = "-teste"
            resValue("string", "app_name", "Alexandria (teste)")
            ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a", "x86_64") }
        }
        release {
            isMinifyEnabled = false
            resValue("string", "app_name", "Alexandria")
            // Só ARM: celulares e tablets. (x86_64 é só para o emulador: ~20 MB a menos)
            ndk { abiFilters += listOf("arm64-v8a", "armeabi-v7a") }
            if (releaseStore != null) signingConfig = signingConfigs.getByName("release")
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    // O libnode.so de cada arquitetura (baixado por scripts/android-libnode.js) vai no APK
    sourceSets {
        getByName("main") {
            jniLibs.directories.add("libnode/bin")
        }
    }

    packaging {
        // Bibliotecas comprimidas: o APK fica bem menor; o Android extrai na instalação
        jniLibs.useLegacyPackaging = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        resValues = true
        buildConfig = true
    }
}

// Nome do APK: Alexandria-0.2.3-android.apk (release) / Alexandria-0.2.3-android-teste.apk (debug)
androidComponents {
    onVariants { variant ->
        variant.outputs.forEach { output ->
            if (output is com.android.build.api.variant.impl.VariantOutputImpl) {
                output.outputFileName.set(if (variant.buildType == "release") "Alexandria-$appVersion-android.apk" else "Alexandria-$appVersion-android-teste.apk")
            }
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.activity:activity-ktx:1.13.0")
}
