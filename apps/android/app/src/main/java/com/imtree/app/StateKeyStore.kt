package com.imtree.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * StateKeyStore: 使用 Android Keystore AES-256-GCM 主密钥保护 engine.json 的 32 字节数据加密密钥(DEK)。
 * 磁盘上只保存经 Keystore 加密后的密文 DEK，明文 DEK 仅在进程启动时在内存解包传给 Go 壳。
 */
object StateKeyStore {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val MASTER_ALIAS = "imtree_engine_master_v1"
    private const val PREFS_NAME = "imtree_keystore"
    private const val PREF_WRAPPED_DEK = "wrapped_dek_v1"
    private const val GCM_TAG_BITS = 128
    private const val GCM_IV_LEN = 12

    @Synchronized
    fun getOrCreateKeyHex(ctx: Context): String {
        val prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val master = getOrCreateMasterKey()
        val existing = prefs.getString(PREF_WRAPPED_DEK, null)
        if (!existing.isNullOrEmpty()) {
            try {
                val raw = Base64.decode(existing, Base64.NO_WRAP)
                if (raw.size > GCM_IV_LEN) {
                    val iv = raw.copyOfRange(0, GCM_IV_LEN)
                    val ct = raw.copyOfRange(GCM_IV_LEN, raw.size)
                    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                    cipher.init(Cipher.DECRYPT_MODE, master, GCMParameterSpec(GCM_TAG_BITS, iv))
                    val dek = cipher.doFinal(ct)
                    if (dek.size == 32) {
                        return dek.joinToString("") { "%02x".format(it) }
                    }
                }
            } catch (_: Exception) {
                // 密钥损坏/重装后重新生成
            }
        }
        val dek = ByteArray(32)
        SecureRandom().nextBytes(dek)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, master)
        val iv = cipher.iv
        val ct = cipher.doFinal(dek)
        val packed = ByteArray(iv.size + ct.size)
        System.arraycopy(iv, 0, packed, 0, iv.size)
        System.arraycopy(ct, 0, packed, iv.size, ct.size)
        prefs.edit().putString(PREF_WRAPPED_DEK, Base64.encodeToString(packed, Base64.NO_WRAP)).apply()
        return dek.joinToString("") { "%02x".format(it) }
    }

    private fun getOrCreateMasterKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (ks.getKey(MASTER_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            MASTER_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        gen.init(spec)
        return gen.generateKey()
    }
}
