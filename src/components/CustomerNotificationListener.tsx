import { useEffect } from "react";
import { toast } from "sonner";
import { supabase } from "@/lib/supabase";
import { getBookingSlotDateTime } from "@/lib/utils";

const CUSTOMER_VOICE_LANG_KEY = "rez1-customer-notif-voice-lang";
export type CustomerVoiceLang = "en" | "ta";

export const getCustomerVoiceLang = (): CustomerVoiceLang => {
  const stored = localStorage.getItem(CUSTOMER_VOICE_LANG_KEY);
  return stored === "ta" ? "ta" : "en";
};

export const setCustomerVoiceLang = (lang: CustomerVoiceLang) => {
  localStorage.setItem(CUSTOMER_VOICE_LANG_KEY, lang);
};

let audioCtx: AudioContext | null = null;
const getAudioContext = () => {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
  }
  return audioCtx;
};

export const primeAudioContext = () => {
  try {
    const ctx = getAudioContext();
    if (ctx.state === "suspended") {
      ctx.resume();
    }
  } catch (_) {}
};

const playChime = async () => {
  const ctx = getAudioContext();
  if (ctx.state === "suspended") await ctx.resume();

  const playTone = (freq: number, startTime: number, duration: number) => {
    const oscillator = ctx.createOscillator();
    const gainNode = ctx.createGain();
    oscillator.connect(gainNode);
    gainNode.connect(ctx.destination);
    oscillator.type = "sine";
    oscillator.frequency.setValueAtTime(freq, startTime);
    gainNode.gain.setValueAtTime(0, startTime);
    gainNode.gain.linearRampToValueAtTime(0.3, startTime + 0.05);
    gainNode.gain.exponentialRampToValueAtTime(0.01, startTime + duration);
    oscillator.start(startTime);
    oscillator.stop(startTime + duration);
  };

  const now = ctx.currentTime;
  playTone(587.33, now, 0.25);
  playTone(880.0, now + 0.15, 0.4);
};

let activeCustomerUtterance: SpeechSynthesisUtterance | null = null;

export const speakCustomerNotification = (englishText: string, tamilText: string) => {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  try {
    if (speechSynthesis.speaking || speechSynthesis.pending) {
      speechSynthesis.cancel();
    }
    if (speechSynthesis.paused) {
      speechSynthesis.resume();
    }

    setTimeout(() => {
      const lang = getCustomerVoiceLang();
      const voices = speechSynthesis.getVoices();
      const text = lang === "ta" ? tamilText : englishText;

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = lang === "ta" ? "ta-IN" : "en-IN";
      utterance.rate = lang === "ta" ? 0.92 : 0.98;
      utterance.pitch = 1.0;
      utterance.volume = 1;

      if (lang === "ta") {
        const preferredTamil = ["Google தமிழ்", "Microsoft Valluvar", "Microsoft Pallavi"];
        const taVoice =
          voices.find((v) => preferredTamil.some((n) => v.name.includes(n))) ||
          voices.find((v) => v.lang.toLowerCase().startsWith("ta") || v.name.toLowerCase().includes("tamil"));
        if (taVoice) utterance.voice = taVoice;
      } else {
        const enVoice =
          voices.find((v) => v.lang.startsWith("en-IN")) ||
          voices.find((v) => v.lang.startsWith("en"));
        if (enVoice) utterance.voice = enVoice;
      }

      activeCustomerUtterance = utterance;
      utterance.onend = () => {
        if (activeCustomerUtterance === utterance) activeCustomerUtterance = null;
      };
      utterance.onerror = () => {
        if (activeCustomerUtterance === utterance) activeCustomerUtterance = null;
      };

      if (speechSynthesis.paused) {
        speechSynthesis.resume();
      }
      speechSynthesis.speak(utterance);
    }, 350);
  } catch (_) {}
};

export function CustomerNotificationListener() {
  useEffect(() => {
    let channelNotifs: ReturnType<typeof supabase.channel> | null = null;
    let channelBookings: ReturnType<typeof supabase.channel> | null = null;
    let expiredInterval: ReturnType<typeof setInterval> | null = null;

    const checkExpiredPendingBookings = async (userId: string) => {
      try {
        const { data: pendingRows } = await supabase
          .from("bookings")
          .select("id, booking_date, booking_time, status, payment_method, payment_status, salons(name)")
          .eq("customer_id", userId)
          .neq("status", "cancelled")
          .neq("status", "completed")
          .or("status.eq.pending_payment,and(payment_method.eq.razorpay,payment_status.eq.pending)");

        if (!pendingRows || pendingRows.length === 0) return;

        const storageKey = "rez1-expired-pending-notified";
        const notifiedKeys: string[] = JSON.parse(localStorage.getItem(storageKey) || "[]");
        const newlyNotified: string[] = [];

        for (const bk of pendingRows as any[]) {
          const slotDt = getBookingSlotDateTime(bk.booking_date, bk.booking_time);
          if (!slotDt) continue;

          if (slotDt.getTime() - Date.now() < 30 * 60 * 1000) {
            const key = `${bk.id}_${bk.booking_date}_${bk.booking_time}`;
            if (notifiedKeys.includes(key)) continue;
            newlyNotified.push(key);

            const salonName = bk.salons?.name || "the salon";
            const dateLabel = new Date(bk.booking_date + "T00:00:00").toLocaleDateString("en-IN", {
              day: "numeric",
              month: "short",
            });

            await supabase.functions.invoke("admin-api", {
              body: {
                action: "INSERT",
                table: "notifications",
                data: {
                  target_type: "individual",
                  target_id: userId,
                  title: "⏰ Pending Booking Slot Passed",
                  message: `Your pending booking at ${salonName} (${dateLabel} at ${bk.booking_time}) has passed. Tap to reschedule to another date/time or cancel the booking.`,
                  notif_type: "booking",
                  is_read: false,
                  sent_by_admin: null,
                },
              },
            });

            toast.warning("⏰ Pending Booking Slot Passed", {
              description: `Your pending slot at ${salonName} (${dateLabel}, ${bk.booking_time}) has passed. Reschedule to another day/time or cancel.`,
              duration: 9000,
              action: {
                label: "Open Pending",
                onClick: () => {
                  window.location.assign("/bookings?tab=pending");
                },
              },
            });

            try {
              playChime();
            } catch (_) {}
            speakCustomerNotification(
              `Your pending booking at ${salonName} has passed. Please reschedule or cancel.`,
              `${salonName} நிலுவையில் உள்ள புக்கிங் நேரம் முடிந்துவிட்டது. தயவு செய்து வேறு நேரத்திற்கு மாற்றவும் அல்லது ரத்து செய்யவும்.`
            );
          }
        }

        if (newlyNotified.length > 0) {
          localStorage.setItem(storageKey, JSON.stringify([...notifiedKeys, ...newlyNotified]));
        }
      } catch (err) {
        console.warn("Expired pending check failed:", err);
      }
    };

    const setupRealtime = async () => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;

      checkExpiredPendingBookings(user.id);
      expiredInterval = setInterval(() => checkExpiredPendingBookings(user.id), 60000);

      channelNotifs = supabase
        .channel(`customer-notifs-${user.id}`)
        .on(
          "postgres_changes",
          {
            event: "INSERT",
            schema: "public",
            table: "notifications",
            filter: `target_id=eq.${user.id}`,
          },
          (payload) => {
            const notif = payload.new as any;
            const isPendingNotif =
              (notif.title || "").toLowerCase().includes("pending") ||
              (notif.message || "").toLowerCase().includes("pending");

            toast(notif.title, {
              description: notif.message,
              action: isPendingNotif
                ? {
                    label: "Open Pending",
                    onClick: () => window.location.assign("/bookings?tab=pending"),
                  }
                : undefined,
            });
            try {
              playChime();
            } catch (e) {
              console.warn("Could not play sound:", e);
            }
            const cleanTitle = String(notif.title || "New notification").replace(/[^\w\s.,!?:-]/g, "");
            const cleanMsg = String(notif.message || "");
            speakCustomerNotification(
              `${cleanTitle}. ${cleanMsg}`,
              `புதிய அறிவிப்பு. ${cleanMsg}`
            );
          }
        )
        .subscribe();

      channelBookings = supabase
        .channel(`customer-bookings-${user.id}`)
        .on(
          "postgres_changes",
          {
            event: "UPDATE",
            schema: "public",
            table: "bookings",
            filter: `customer_id=eq.${user.id}`,
          },
          (payload) => {
            const booking = payload.new as any;

            if (booking.status === "cancelled" && booking.cancelled_by === "owner") {
              toast.error("⚠️ Booking Cancelled by Salon", {
                description: `Emergency: your booking on ${new Date(booking.booking_date + "T00:00:00").toLocaleDateString("en-IN", { day: "numeric", month: "short" })} at ${booking.booking_time} was cancelled by the salon. Please select a reschedule slot or request a full refund.`,
                duration: 8000,
              });

              try {
                playChime();
              } catch (e) {
                console.warn("Could not play sound:", e);
              }
              speakCustomerNotification(
                "Your booking was cancelled by the salon. You can reschedule or request a full refund.",
                "சலூன் மூலம் உங்கள் புக்கிங் ரத்து செய்யப்பட்டுள்ளது. நீங்கள் வேறு நேரத்திற்கு மாற்றலாம் அல்லது முழு பணத்தைத் திரும்பப் பெறலாம்."
              );

              window.dispatchEvent(new Event("rez1-bookings-reload"));
            }
          }
        )
        .subscribe();
    };

    setupRealtime();

    const { data: { subscription: authSub } } = supabase.auth.onAuthStateChange((event, session) => {
      if ((event === "SIGNED_IN" || event === "TOKEN_REFRESHED") && session?.user) {
        if (channelNotifs) supabase.removeChannel(channelNotifs);
        if (channelBookings) supabase.removeChannel(channelBookings);
        if (expiredInterval) clearInterval(expiredInterval);
        setupRealtime();
      }
    });

    const prime = () => primeAudioContext();
    window.addEventListener("click", prime, { once: true });
    window.addEventListener("touchstart", prime, { once: true });

    return () => {
      window.removeEventListener("click", prime);
      window.removeEventListener("touchstart", prime);
      authSub.unsubscribe();
      if (expiredInterval) clearInterval(expiredInterval);
      if (channelNotifs) supabase.removeChannel(channelNotifs);
      if (channelBookings) supabase.removeChannel(channelBookings);
    };
  }, []);

  return null;
}
