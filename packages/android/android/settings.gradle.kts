/**
 * The Android app's Gradle build: the app module, and the shell module that
 * Groundwork's sync copies into `shell/` (`sync.json` at the repository's
 * root), which is never edited here.
 */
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

rootProject.name = "upkeep-android"

include(":app", ":shell")
