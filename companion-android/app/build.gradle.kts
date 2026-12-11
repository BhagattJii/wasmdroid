plugins {
	id("com.android.application")
	kotlin("android")
}

android {
	namespace = "com.wasmdroid.companion"
	compileSdk = 35

	defaultConfig {
		applicationId = "com.wasmdroid.companion"
		minSdk = 26
		targetSdk = 35
		versionCode = 1
		versionName = "1.0"
	}

	buildTypes {
		release {
			isMinifyEnabled = true
			isShrinkResources = true
			proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
		}
	}

	compileOptions {
		sourceCompatibility = JavaVersion.VERSION_17
		targetCompatibility = JavaVersion.VERSION_17
	}

	packaging {
		resources {
			excludes += setOf("META-INF/*.version", "META-INF/AL2.0", "META-INF/LGPL2.1")
		}
	}
}

kotlin {
	compilerOptions {
		jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
	}
}

dependencies {
	implementation("org.java-websocket:Java-WebSocket:1.6.0")
	implementation("androidx.browser:browser:1.8.0")
	testImplementation("junit:junit:4.13.2")
}
