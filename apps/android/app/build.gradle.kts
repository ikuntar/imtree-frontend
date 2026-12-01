plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.imtree.app"
    compileSdk = 34

    defaultConfig {
        applicationId = "com.imtree.app"
        minSdk = 26
        targetSdk = 34
        versionCode = 1
        versionName = "0.1.0"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
        }
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    // 引擎二进制以 lib*.so 放进 jniLibs,安装时解压到 nativeLibraryDir(Android 10+ 只允许从那里 exec)
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
}
