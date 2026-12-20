// Alexandria para Android — projeto Gradle.
// Antes do build, rode `node scripts/android-build.js` na raiz (prepara o Node e as telas).
pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "Alexandria"
include(":app")
