import { useState, useEffect } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { motion, AnimatePresence } from "framer-motion";
import { Calendar, Clock, MapPin, X, AlertTriangle, RefreshCcw, AlertCircle, CreditCard, Loader2 } from "lucide-react";
import BackButton from "@/components/BackButton";
import Logo from "@/components/Logo";
import { supabase } from "@/lib/supabase";
import { toast } from "sonner";
import { getBookingSlotDateTime, FREE_CANCEL_MIN_MINUTES } from "@/lib/utils";
import { getBookingSlotDateTime, FREE_CANCEL_MIN_MINUTES } from "@/lib/utils";

type Tab = "upcoming" | "pending" | "completed" | "cancelled";

const BookingsPage = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialTab = searchParams.get("tab");
  const [activeTab, setActiveTab] = useState<Tab>(
    initialTab === "pending" || initialTab === "completed" || initialTab === "cancelled" ? initialTab : "upcoming"
  );

  useEffect(() => {
    const tabParam = searchParams.get("tab");
    if (tabParam === "pending" || tabParam === "upcoming" || tabParam === "completed" || tabParam === "cancelled") {
      setActiveTab(tabParam);
    }
  }, [searchParams]);
  const [bookings, setBookings] = useState<{
    upcoming: any[];
    pending: any[];
    completed: any[];
    cancelled: any[];
  }>({
    upcoming: [],
    pending: [],
    completed: [],
    cancelled: [],
  });
  const [loading, setLoading] = useState(true);
  const [isPayingBookingId, setIsPayingBookingId] = useState<string | null>(null);
  const [slotAvailabilityMap, setSlotAvailabilityMap] = useState<Record<string, { available: boolean; seatsLeft: number; totalSeats: number }>>({});

  // Cancel modal state
  const [cancelTarget, setCancelTarget] = useState<any>(null); // booking object being cancelled
  const [cancelReason, setCancelReason] = useState("");
  const [isCancelling, setIsCancelling] = useState(false);

  const tabs: { key: Tab; label: string }[] = [
    { key: "upcoming", label: "Upcoming" },
    { key: "pending", label: "Pending" },
    { key: "completed", label: "Completed" },
    { key: "cancelled", label: "Cancelled" },
  ];

  const fetchBookings = async () => {
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      setLoading(false);
      return;
    }

    const { data, error } = await supabase
      .from("bookings")
      .select(
        `
        *,
        salons (
          name,
          address
        )
      `,
      )
      .eq("customer_id", user.id)
      .order("booking_date", { ascending: false });

    if (data) {
      const todayStr = new Date().toISOString().split("T")[0];

      const grouped = {
        upcoming: [] as any[],
        pending: [] as any[],
        completed: [] as any[],
        cancelled: [] as any[],
      };

      data.forEach((b: any) => {
        if (b.status === "cancelled") {
          grouped.cancelled.push(b);
        } else if (b.status === "pending_payment" || (b.payment_method === "razorpay" && b.payment_status === "pending")) {
          grouped.pending.push(b);
        } else if (b.status === "completed") {
          grouped.completed.push(b);
        } else if (b.booking_date >= todayStr) {
          grouped.upcoming.push(b);
        } else {
          grouped.completed.push(b);
        }
      });

      // Ensure upcoming & pending are sorted ascending (soonest first)
      const sortSoonest = (a: any, b: any) => {
        return (
          new Date(`${a.booking_date}T${a.booking_time}`).getTime() -
          new Date(`${b.booking_date}T${b.booking_time}`).getTime()
        );
      };
      grouped.upcoming.sort(sortSoonest);
      grouped.pending.sort(sortSoonest);

      setBookings(grouped);

      // Automatically recheck seat availability for all pending bookings
      if (grouped.pending.length > 0) {
        Promise.all(
          grouped.pending.map(async (bk: any) => {
            try {
              const { data: salonInfo } = await supabase
                .from("salons")
                .select("total_seats, is_emergency_mode, is_booking_paused")
                .eq("id", bk.salon_id)
                .single();

              if (!salonInfo || salonInfo.is_emergency_mode || salonInfo.is_booking_paused) {
                return { id: bk.id, available: false, seatsLeft: 0, totalSeats: salonInfo?.total_seats || 4 };
              }

              const { data: blocked } = await supabase
                .from("slots")
                .select("id")
                .eq("salon_id", bk.salon_id)
                .eq("slot_date", bk.booking_date)
                .eq("slot_time", bk.booking_time)
                .eq("status", "blocked");

              if (blocked && blocked.length > 0) {
                return { id: bk.id, available: false, seatsLeft: 0, totalSeats: salonInfo.total_seats || 4 };
              }

              const { data: slotBks } = await supabase
                .from("bookings")
                .select("person_count, status, payment_status, payment_method")
                .eq("salon_id", bk.salon_id)
                .eq("booking_date", bk.booking_date)
                .eq("booking_time", bk.booking_time)
                .neq("id", bk.id)
                .not("status", "in", '("cancelled","rejected","pending_payment")');

              const bookedCount = (slotBks || []).reduce((acc: number, curr: any) => {
                if (curr.payment_method === "razorpay" && curr.payment_status === "pending") return acc;
                return acc + (curr.person_count || 1);
              }, 0);

              const maxSeats = salonInfo.total_seats || 4;
              const seatsLeft = Math.max(0, maxSeats - bookedCount);
              const available = seatsLeft >= (bk.person_count || 1);

              return { id: bk.id, available, seatsLeft, totalSeats: maxSeats };
            } catch {
              return { id: bk.id, available: true, seatsLeft: 4, totalSeats: 4 };
            }
          })
        ).then((results) => {
          const map: Record<string, { available: boolean; seatsLeft: number; totalSeats: number }> = {};
          results.forEach((r) => {
            if (r) map[r.id] = r;
          });
          setSlotAvailabilityMap(map);
        });
      }
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchBookings();

    const handleReload = () => {
      setLoading(true);
      fetchBookings();
    };

    window.addEventListener("rez1-bookings-reload", handleReload);
    return () => {
      window.removeEventListener("rez1-bookings-reload", handleReload);
    };
  }, []);

  const currentBookings = bookings[activeTab];

  const formatSlotLabel = (time: string) => {
    if (!time) return "";
    const [h, m] = time.split(":").map(Number);
    const hour12 = h === 0 ? 12 : (h > 12 ? h - 12 : h);
    const ampm = h >= 12 ? "PM" : "AM";
    return `${hour12}:${m?.toString().padStart(2, "0") || "00"} ${ampm}`;
  };

  // ── RECHECK SLOT & COMPLETE PAYMENT ──
  const handleCompletePayment = async (b: any) => {
    setIsPayingBookingId(b.id);
    const checkToast = toast.loading("Checking live seat availability at salon...", { duration: 10000 });
    try {
      // 1. Recheck salon status
      const { data: salonData, error: salonErr } = await supabase
        .from("salons")
        .select("id, name, address, total_seats, is_emergency_mode, is_booking_paused, salon_images")
        .eq("id", b.salon_id)
        .single();

      if (salonErr || !salonData) {
        toast.error("Could not fetch salon details. Please try again.", { id: checkToast });
        setIsPayingBookingId(null);
        return;
      }

      if (salonData.is_emergency_mode || salonData.is_booking_paused) {
        toast.error("This salon is currently closed or not taking bookings. Please choose another time or cancel.", { id: checkToast, duration: 6000 });
        setIsPayingBookingId(null);
        return;
      }

      // 2. Recheck if slot is blocked by owner
      const { data: blockedSlots } = await supabase
        .from("slots")
        .select("id")
        .eq("salon_id", b.salon_id)
        .eq("slot_date", b.booking_date)
        .eq("slot_time", b.booking_time)
        .eq("status", "blocked");

      if (blockedSlots && blockedSlots.length > 0) {
        toast.error("Sorry, this time slot has been blocked by the salon. Please choose another slot.", { id: checkToast, duration: 6000 });
        setIsPayingBookingId(null);
        return;
      }

      // 3. Recheck slot capacity (excluding this booking itself)
      const { data: slotBookings } = await supabase
        .from("bookings")
        .select("person_count, status, payment_status, payment_method")
        .eq("salon_id", b.salon_id)
        .eq("booking_date", b.booking_date)
        .eq("booking_time", b.booking_time)
        .neq("id", b.id)
        .not("status", "in", '("cancelled","rejected","pending_payment")');

      const currentBookedSeats = (slotBookings || []).reduce((acc: number, curr: any) => {
        if (curr.payment_method === "razorpay" && curr.payment_status === "pending") return acc;
        return acc + (curr.person_count || 1);
      }, 0);

      const requiredSeats = b.person_count || 1;
      const totalSeats = salonData.total_seats || 4;

      const slotDt = getBookingSlotDateTime(b.booking_date, b.booking_time);
      if (slotDt && (slotDt.getTime() - Date.now()) < 30 * 60 * 1000) {
        toast.error("Slots must be booked at least 30 minutes before the appointment time. Please cancel and choose a later slot.", { id: checkToast, duration: 7000 });
        setIsPayingBookingId(null);
        return;
      }

      if (currentBookedSeats + requiredSeats > totalSeats) {
        toast.error("Sorry, this slot no longer has available seats. Please cancel or choose another time.", { id: checkToast, duration: 7000 });
        setIsPayingBookingId(null);
        return;
      }

      toast.success("✓ Seat confirmed available! Opening payment...", { id: checkToast, duration: 2500 });

      // 4. Slot is AVAILABLE! Create Razorpay order
      const { data: orderResult, error: orderErr } = await supabase.functions.invoke("create-razorpay-order", {
        body: {
          amount: Number(b.total_amount),
          salonId: b.salon_id,
          currency: "INR",
          bookingId: b.id,
        }
      });

      if (orderErr || !orderResult?.success || !orderResult?.orderId) {
        const errMsg = orderResult?.error || orderErr?.message || "Failed to initialize payment gateway.";
        toast.error(errMsg);
        setIsPayingBookingId(null);
        return;
      }

      // 5. Load Razorpay checkout script
      const loadRazorpay = () => new Promise<boolean>((resolve) => {
        if ((window as any).Razorpay) { resolve(true); return; }
        const script = document.createElement("script");
        script.src = "https://checkout.razorpay.com/v1/checkout.js";
        script.onload = () => resolve(true);
        script.onerror = () => resolve(false);
        document.body.appendChild(script);
      });

      const loaded = await loadRazorpay();
      if (!loaded) {
        toast.error("Failed to load payment gateway. Please check your connection.");
        setIsPayingBookingId(null);
        return;
      }

      const { data: { user } } = await supabase.auth.getUser();
      const { data: customerData } = await supabase
        .from("customers")
        .select("phone, full_name")
        .eq("id", user?.id)
        .maybeSingle();

      const options = {
        key: orderResult.keyId,
        amount: orderResult.amount,
        currency: orderResult.currency,
        name: salonData.name,
        description: `Booking at ${salonData.name}`,
        image: salonData.salon_images?.[0] || undefined,
        order_id: orderResult.orderId,
        prefill: {
          name: customerData?.full_name || user?.user_metadata?.full_name || "Customer",
          contact: customerData?.phone || user?.phone || "",
          email: user?.email || "",
        },
        notes: {
          booking_id: b.id,
          salon_id: b.salon_id,
        },
        theme: { color: "#B8860B" },
        handler: async (response: any) => {
          setIsPayingBookingId(b.id);
          try {
            const { data: verifyResult, error: verifyErr } = await supabase.functions.invoke("verify-razorpay-payment", {
              body: {
                razorpay_order_id: response.razorpay_order_id,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature,
                booking_id: b.id,
              }
            });

            if (verifyErr || !verifyResult?.success) {
              toast.error(verifyResult?.error || "Payment verification failed. Please contact support.");
              setIsPayingBookingId(null);
              return;
            }

            toast.success("Payment verified! Booking confirmed.");
            setIsPayingBookingId(null);
            navigate(`/confirmation/${b.salon_id}`, {
              state: {
                booking: verifyResult.booking || { ...b, status: "upcoming", payment_status: "paid" },
                finalPayableAmount: b.total_amount,
                personCount: b.person_count || 1,
                paymentVerified: true,
              },
              replace: true,
            });
          } catch (vErr) {
            console.error("Payment verification error:", vErr);
            toast.error("Payment verification failed.");
            setIsPayingBookingId(null);
          }
        },
        modal: {
          ondismiss: () => {
            setIsPayingBookingId(null);
            toast.info("Payment was cancelled. You can complete it anytime before your appointment.", { duration: 3500 });
          }
        }
      };

      const rzp = new (window as any).Razorpay(options);
      rzp.on("payment.failed", (response: any) => {
        toast.error(`Payment failed: ${response.error?.description || "Please try again."}`);
        setIsPayingBookingId(null);
      });
      rzp.open();

    } catch (err: any) {
      console.error("Complete payment error:", err);
      toast.error("Unable to process payment right now. Please try again.");
      setIsPayingBookingId(null);
    }
  };

  // ── CANCEL BOOKING ──
  const handleCancelConfirm = async () => {
    if (!cancelTarget || isCancelling) return;
    setIsCancelling(true);

    try {
      const { data: { user } } = await supabase.auth.getUser();

      const { data, error } = await supabase.functions.invoke("cancel-booking", {
        body: {
          booking_id: cancelTarget.id,
          cancel_reason: cancelReason.trim() || "Cancelled by customer",
        },
      });

      if (error || !data?.success) {
        toast.error(data?.error || error?.message || "Failed to cancel booking");
        return;
      }

      const isPending = cancelTarget.status === "pending_payment" || (cancelTarget.payment_method === "razorpay" && cancelTarget.payment_status === "pending");

      // Build success toast with refund info
      if (isPending) {
        toast.success("Pending booking cancelled successfully.");
      } else {
        const refundAmt = data.refund_amount ?? getRefundPreview(cancelTarget).refundAmount;
        if (data.refund_status === "no_refund") {
          toast.info(
            "Booking cancelled. No refund is applicable as cancellation was within 1 hour of the appointment.",
            { duration: 8000 }
          );
        } else if (data.refund_status === "processing" || (refundAmt > 0 && data.refund_status !== 'failed')) {
          toast.success(
            `Booking cancelled! Refund of ₹${refundAmt} initiated — will be credited within 2–7 business days depending on your bank. Transaction/platform fee ₹${data.platform_fee ?? 25} is non-refundable.`,
            { duration: 8000 }
          );
        } else if (data.refund_status === 'failed') {
          toast.warning(`Booking cancelled, but the automatic refund could not be processed. Request assistance from your booking card below.`, { duration: 8000 });
        } else {
          toast.success("Booking cancelled successfully.");
        }
      }

      // \u2500\u2500 DEDUCT 10 POINTS FOR CANCELLATION (safe deduction, min 0) \u2500\u2500
      if (user && !isPending) {
        try {
          const { data: customerData } = await supabase
            .from("customers")
            .select("reward_points")
            .eq("id", user.id)
            .maybeSingle();

          const currentPoints = customerData?.reward_points || 0;
          if (currentPoints > 0) {
            const newPoints = Math.max(0, currentPoints - 10);
            const pointsToDeduct = Math.min(10, currentPoints);

            await supabase
              .from("customers")
              .update({ reward_points: newPoints })
              .eq("id", user.id);

            // Record transaction (non-blocking)
            await supabase.functions.invoke("admin-api", {
              body: {
                action: "INSERT",
                table: "reward_transactions",
                data: {
                  user_id: user.id,
                  points: -pointsToDeduct,
                  transaction_type: "Booking Cancelled",
                  description: "10 points deducted for booking cancellation",
                  booking_id: cancelTarget.id,
                  created_at: new Date().toISOString(),
                }
              }
            });
          }
        } catch (ptErr) {
          console.warn("Points deduction on cancellation failed (non-blocking):", ptErr);
        }
      }

      setCancelTarget(null);
      setCancelReason("");
      // Refresh bookings
      setLoading(true);
      await fetchBookings();
    } catch (err: any) {
      toast.error("Something went wrong. Please try again.");
    } finally {
      setIsCancelling(false);
    }
  };

  // Compute refund preview for modal (1+ hour before slot -> full service refund excl. transaction fee; < 1 hour -> no refund)
  const getRefundPreview = (b: any) => {
    const subtotal      = Number(b?.subtotal       ?? 0);
    const offerDiscount = Number(b?.offer_discount ?? 0);
    const platformFee   = Number(b?.platform_fee   ?? 25);
    const totalAmount   = Number(b?.total_amount   ?? 0);
    const slotDt        = getBookingSlotDateTime(b?.booking_date, b?.booking_time);
    const minutesUntilSlot = slotDt ? (slotDt.getTime() - Date.now()) / 60000 : 9999;
    const isEligibleForRefund = minutesUntilSlot >= FREE_CANCEL_MIN_MINUTES;
    const serviceAmount = subtotal - offerDiscount;
    const refundAmount  = isEligibleForRefund ? Math.max(0, Math.min(serviceAmount, totalAmount - platformFee)) : 0;
    return { refundAmount, platformFee, isEligibleForRefund };
  };

  // Refund status badge helpers
  const refundBadge = (b: any) => {
    const status = b.refund_status;
    const amount = b.refund_amount ?? Math.max(0, (b.total_amount || 0) - (b.platform_fee || 25));

    if (status === "processing") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2.5 py-1 text-[10px] font-bold text-amber-400">
          <RefreshCcw className="h-2.5 w-2.5 animate-spin" />
          Refund Initiated · ₹{amount} · 2-7 business days
        </span>
      );
    }
    if (status === "refunded") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-green-500/15 px-2.5 py-1 text-[10px] font-bold text-green-400">
          ✓ Refund Sent to Bank · ₹{amount}
        </span>
      );
    }
    if (status === "failed") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-red-500/15 px-2.5 py-1 text-[10px] font-bold text-red-400">
          ✗ Refund Failed · Action Required Below
        </span>
      );
    }
    if (status === "refund_requested") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-purple-500/15 px-2.5 py-1 text-[10px] font-bold text-purple-400">
          🚨 Refund Help Requested · Admin Reviewing
        </span>
      );
    }
    if (status === "no_refund") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/15 px-2.5 py-1 text-[10px] font-bold text-zinc-400">
          No Refund (&lt; 1 hr before slot)
        </span>
      );
    }
    if (status === "no_refund") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-zinc-500/15 px-2.5 py-1 text-[10px] font-bold text-zinc-400">
          No Refund (&lt; 1 hr before slot)
        </span>
      );
    }
    if (status === "pending_choice") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/15 px-2.5 py-1 text-[10px] font-bold text-primary">
          Choose: Refund or Reschedule below
        </span>
      );
    }
    return null;
  };

  const isOlderThan1Hour = (dateStr: string) => {
    if (!dateStr) return true;
    const time = new Date(dateStr).getTime();
    return (Date.now() - time) > 3600000; // 1 hour in ms
  };

  const handleRequestAdminRefund = async (bookingId: string) => {
    try {
      const confirmReq = window.confirm(
        "Has it been over 1 hour without receiving your refund? This will escalate your request to Admin for direct verification."
      );
      if (!confirmReq) return;

      const { error } = await supabase
        .from("bookings")
        .update({
          refund_status: "refund_requested",
          updated_at: new Date().toISOString(),
        })
        .eq("id", bookingId);

      if (error) throw error;

      toast.success("Refund request submitted to Admin! They will verify and process it shortly.");
      fetchBookings();
    } catch (err: any) {
      toast.error("Failed to submit refund request. Please try again.");
    }
  };

  return (
    <div className="min-h-[100dvh] bg-background safe-bottom">
      {/* ── Cancel Confirmation Modal ── */}
      <AnimatePresence>
        {cancelTarget && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-[100] flex items-end justify-center sm:items-center"
            style={{ background: "rgba(0,0,0,0.75)" }}
            onClick={(e) => { if (e.target === e.currentTarget) { setCancelTarget(null); setCancelReason(""); } }}
          >
            <motion.div
              initial={{ y: "100%" }}
              animate={{ y: 0 }}
              exit={{ y: "100%" }}
              transition={{ type: "spring", damping: 32, stiffness: 320 }}
              className="w-full max-w-md rounded-t-3xl sm:rounded-3xl overflow-hidden shadow-2xl"
              style={{ background: "#0D0D10", border: "1px solid rgba(184,134,11,0.2)" }}
            >
              {/* Modal header */}
              <div
                className="flex items-center justify-between px-5 pt-5 pb-4 border-b"
                style={{ borderColor: "rgba(184,134,11,0.15)" }}
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-400" />
                  <h3 className="font-display text-base font-bold text-white">Cancel Booking</h3>
                </div>
                <button
                  onClick={() => { setCancelTarget(null); setCancelReason(""); }}
                  className="rounded-full p-1.5 transition-all"
                  style={{ background: "rgba(255,255,255,0.07)" }}
                >
                  <X className="h-4 w-4 text-white/60" />
                </button>
              </div>

              <div className="px-5 py-4 space-y-4">
                {/* Booking info */}
                <div className="rounded-xl p-3" style={{ background: "rgba(255,255,255,0.04)" }}>
                  <p className="text-sm font-bold text-white">{cancelTarget?.salons?.name}</p>
                  <p className="mt-1 text-xs" style={{ color: "#888" }}>
                    {cancelTarget?.booking_date
                      ? new Date(cancelTarget.booking_date + "T00:00:00").toLocaleDateString("en-IN", {
                          weekday: "long", day: "numeric", month: "long",
                        })
                      : ""}{" "}
                    at {formatSlotLabel(cancelTarget?.booking_time)}
                  </p>
                </div>

                {/* Refund breakdown */}
                {(() => {
                  const { refundAmount, platformFee, isEligibleForRefund } = getRefundPreview(cancelTarget);
                  const isPaid = cancelTarget?.payment_status === "paid";

                  return isPaid ? (
                    !isEligibleForRefund ? (
                      <div className="rounded-xl p-3 space-y-1.5" style={{ background: "rgba(227,24,55,0.08)", border: "1px solid rgba(227,24,55,0.25)" }}>
                        <p className="text-[10px] font-bold uppercase tracking-wider text-red-400">
                          No Refund Applicable
                        </p>
                        <p className="text-xs text-red-300/90">
                          Cancellations made less than 1 hour before the appointment time are not eligible for a refund.
                        </p>
                      </div>
                    ) : (
                      <div className="rounded-xl p-3 space-y-2" style={{ background: "rgba(184,134,11,0.08)", border: "1px solid rgba(184,134,11,0.2)" }}>
                        <p className="text-[10px] font-bold uppercase tracking-wider" style={{ color: "#B8860B" }}>
                          Refund Breakdown
                        </p>
                        <div className="flex justify-between text-xs" style={{ color: "#bbb" }}>
                          <span>Service Amount (refundable)</span>
                          <span className="font-bold text-green-400">₹{refundAmount}</span>
                        </div>
                        <div className="flex justify-between text-xs" style={{ color: "#bbb" }}>
                          <span>Transaction / Platform Fee (non-refundable)</span>
                          <span className="font-bold text-red-400">₹{platformFee}</span>
                        </div>
                        <div className="border-t pt-2 flex justify-between text-xs font-bold" style={{ borderColor: "rgba(184,134,11,0.2)" }}>
                          <span style={{ color: "#B8860B" }}>You will receive</span>
                          <span style={{ color: "#B8860B" }}>₹{refundAmount} · within 2-7 business days</span>
                        </div>
                      </div>
                    )
                  ) : (
                    <div className="rounded-xl p-3" style={{ background: "rgba(255,255,255,0.04)" }}>
                      <p className="text-xs" style={{ color: "#aaa" }}>
                        {cancelTarget?.status === 'pending_payment' || (cancelTarget?.payment_method === 'razorpay' && cancelTarget?.payment_status === 'pending')
                          ? "This booking was not completed or paid. Cancelling it will safely release the slot without any charges or point deductions."
                          : cancelTarget?.payment_status !== 'paid'
                          ? "Payment not confirmed — no refund will be processed."
                          : "UPI direct payments are refunded manually by the salon."}
                      </p>
                    </div>
                  );
                })()}

                {/* Cancel reason */}
                <div>
                  <label className="block text-[10px] font-bold uppercase tracking-wider mb-1.5" style={{ color: "#888" }}>
                    Reason (optional)
                  </label>
                  <textarea
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    placeholder="Tell us why you're cancelling..."
                    rows={2}
                    className="w-full rounded-xl px-3 py-2.5 text-sm resize-none outline-none transition-all"
                    style={{
                      background: "rgba(255,255,255,0.05)",
                      border: "1px solid rgba(255,255,255,0.1)",
                      color: "#eee",
                    }}
                    onFocus={(e) => (e.currentTarget.style.borderColor = "rgba(184,134,11,0.5)")}
                    onBlur={(e) => (e.currentTarget.style.borderColor = "rgba(255,255,255,0.1)")}
                  />
                </div>
              </div>

              {/* Action buttons */}
              <div className="px-5 pb-6 space-y-2">
                <button
                  onClick={handleCancelConfirm}
                  disabled={isCancelling}
                  className="w-full py-4 rounded-2xl text-sm font-bold text-white transition-all active:scale-[0.98] disabled:opacity-60"
                  style={{ background: "linear-gradient(135deg, #e31837, #b01229)" }}
                >
                  {isCancelling ? "Cancelling..." : "Yes, Cancel Booking"}
                </button>
                <button
                  onClick={() => { setCancelTarget(null); setCancelReason(""); }}
                  disabled={isCancelling}
                  className="w-full py-3 rounded-2xl text-sm font-semibold transition-all active:scale-[0.98]"
                  style={{ background: "transparent", border: "1px solid rgba(255,255,255,0.08)", color: "#888" }}
                >
                  Keep Booking
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Header ── */}
      <div className="sticky top-0 z-40 flex items-center justify-between border-b border-border bg-background/95 backdrop-blur-md px-4 py-3">
        <h2 className="font-display text-lg font-bold text-foreground">
          My Bookings
        </h2>
        <Logo size="sm" showText={false} />
      </div>

      <div className="mx-auto max-w-lg px-4 pt-4">
        {/* Tabs */}
        <div className="mb-4 flex gap-1 rounded-2xl bg-muted p-1">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={`flex-1 rounded-xl py-2 text-xs sm:text-sm font-medium transition-all ${
                activeTab === tab.key
                  ? "bg-card text-foreground shadow-sm"
                  : "text-muted-foreground"
              }`}
            >
              {tab.label}
              {tab.key === "upcoming" && bookings.upcoming.length > 0 && (
                <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[9px] font-bold text-primary-foreground">
                  {bookings.upcoming.length}
                </span>
              )}
              {tab.key === "pending" && bookings.pending.length > 0 && (
                <span className="ml-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold text-black">
                  {bookings.pending.length}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Top Pending Alert Banner on Upcoming */}
        {activeTab === "upcoming" && bookings.pending.length > 0 && (
          <div
            onClick={() => setActiveTab("pending")}
            className="mb-4 flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 cursor-pointer hover:bg-amber-500/15 transition-all active:scale-[0.99]"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 text-amber-400 shrink-0" />
              <span className="text-xs font-semibold text-amber-300">
                {bookings.pending.length} {bookings.pending.length === 1 ? "booking" : "bookings"} pending payment
              </span>
            </div>
            <span className="text-[11px] font-bold text-amber-400 underline shrink-0">Complete Payment →</span>
          </div>
        )}

        {/* Bookings List */}
        {loading ? (
          <div className="mt-16 text-center text-sm text-muted-foreground">
            Loading bookings...
          </div>
        ) : currentBookings.length === 0 ? (
          <div className="mt-16 text-center">
            <Calendar className="mx-auto h-12 w-12 text-muted-foreground/40" />
            <p className="mt-3 text-sm text-muted-foreground">
              No {activeTab} bookings
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-3 pb-8">
            {currentBookings.map((b, i) => (
              <motion.div
                key={b.id}
                initial={{ opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.08 }}
                className="rounded-2xl border border-border bg-card p-4"
              >
                {/* Salon name + status badge */}
                <div className="flex items-start justify-between gap-2">
                  <h4 className="font-display text-base font-semibold text-foreground">
                    {b.salons?.name || "Unknown Salon"}
                  </h4>
                  {b.status === "pending_payment" || (b.payment_method === "razorpay" && b.payment_status === "pending") ? (
                    <span className="shrink-0 rounded-full border border-amber-500/30 bg-amber-500/15 px-2 py-0.5 text-[9px] font-semibold text-amber-400">
                      ⏳ Payment Pending
                    </span>
                  ) : activeTab === "cancelled" ? (
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[9px] font-medium ${
                      b.cancelled_by === 'owner' || b.cancelled_by === 'emergency' || b.cancelled_by === 'admin'
                        ? 'bg-orange-500/15 text-orange-400'
                        : 'bg-muted text-muted-foreground'
                    }`}>
                      {b.cancelled_by === 'emergency'
                        ? '🚨 Emergency'
                        : b.cancelled_by === 'admin'
                        ? 'Admin Cancelled'
                        : b.cancelled_by === 'owner'
                        ? 'Salon Cancelled'
                        : b.cancel_reason
                          ? (b.cancel_reason.length > 20 ? b.cancel_reason.slice(0, 20) + '…' : b.cancel_reason)
                          : 'You Cancelled'}
                    </span>
                  ) : null}
                </div>

                <p className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                  <MapPin className="h-3 w-3" />
                  {b.salons?.address || ""}
                </p>

                <div className="mt-3 flex items-center gap-4 text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Calendar className="h-3 w-3" />
                    {new Date(b.booking_date + "T00:00:00").toLocaleDateString("en-IN", {
                      year: "numeric",
                      month: "short",
                      day: "numeric",
                    })}
                  </span>
                  <span className="flex items-center gap-1">
                    <Clock className="h-3 w-3" />
                    {formatSlotLabel(b.booking_time)}
                  </span>
                </div>

                <div className="mt-2 flex items-center justify-between">
                  <p className="text-xs text-muted-foreground">
                    Booking ID: {b.id.slice(0, 8).toUpperCase()}
                  </p>
                  <p className="text-sm font-bold text-primary">
                    ₹{b.total_amount}
                  </p>
                </div>

                {/* Pending payment notice with live seat availability */}
                {(b.status === "pending_payment" || (b.payment_method === "razorpay" && b.payment_status === "pending")) && b.status !== "cancelled" && (
                  <div className="mt-2.5 rounded-xl border border-amber-500/25 bg-amber-500/10 p-2.5 text-[11px] text-amber-300">
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-semibold flex items-center gap-1.5 text-xs text-amber-300">
                        <Clock className="h-3.5 w-3.5 text-amber-400" />
                        Live Seat Availability:
                      </span>
                      {slotAvailabilityMap[b.id] ? (
                        slotAvailabilityMap[b.id].available ? (
                          <span className="font-bold text-green-400 flex items-center gap-1 text-[11px]">
                            <span className="h-2 w-2 rounded-full bg-green-400 animate-pulse" />
                            Available ({slotAvailabilityMap[b.id].seatsLeft} {slotAvailabilityMap[b.id].seatsLeft === 1 ? "seat" : "seats"} left)
                          </span>
                        ) : (
                          <span className="font-bold text-red-400 flex items-center gap-1 text-[11px]">
                            <span className="h-2 w-2 rounded-full bg-red-400" />
                            Slot Full (0 seats left)
                          </span>
                        )
                      ) : (
                        <span className="text-muted-foreground flex items-center gap-1 text-[10px]">
                          <Loader2 className="h-3 w-3 animate-spin" /> Checking seats...
                        </span>
                      )}
                    </div>
                    <p className="text-[10px] text-amber-300/80">
                      {slotAvailabilityMap[b.id]
                        ? (slotAvailabilityMap[b.id].available
                            ? "Seats are currently open for this slot. Complete payment now to confirm your booking."
                            : "All seats for this time have been taken by other customers. Please cancel or choose another time.")
                        : "Automatically checking live seat availability before payment."}
                    </p>
                  </div>
                )}

                {/* Refund badge (on cancelled tab) */}
                {activeTab === "cancelled" && (
                  <div className="mt-2">
                    {refundBadge(b)}

                    {(b.cancelled_by === 'owner' || b.cancelled_by === 'emergency' || b.cancelled_by === 'admin') && (!b.refund_status || b.refund_status === 'pending_choice') && (
                      <div className="mt-3 rounded-xl border border-primary/20 bg-primary/5 p-3">
                        <p className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                          <AlertTriangle className="h-3.5 w-3.5 text-primary" />
                          {b.cancelled_by === 'emergency' ? '🚨 Emergency Closure' : b.cancelled_by === 'admin' ? 'Cancelled by Admin' : 'Cancelled by Salon'}
                        </p>
                        <p className="mt-1 text-[11px] text-muted-foreground">
                          {b.payment_status === 'paid'
                            ? (b.cancelled_by === 'emergency'
                              ? 'The salon had to close due to an emergency. You are eligible for a free reschedule or a full refund.'
                              : 'This booking was cancelled. You are eligible for a free reschedule to another slot or a full refund.')
                            : (b.cancelled_by === 'emergency'
                              ? 'The salon had to close due to an emergency. You can reschedule your slot for free. For UPI/direct refunds, contact the salon.'
                              : 'This booking was cancelled. You can reschedule your slot for free. For UPI/direct refunds, contact the salon.')}
                        </p>
                        <div className="mt-3 flex items-center gap-2">
                          <button
                            onClick={() => {
                              navigate(`/salon/${b.salon_id}`, {
                                state: {
                                  reschedulingBookingId: b.id,
                                  personCount: b.person_count || 1,
                                  selectedServices: b.services?.map((s: any) => s.id) || [],
                                  servicesContent: b.services || [],
                                }
                              });
                            }}
                            className="flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground transition-all active:scale-[0.97]"
                          >
                            <RefreshCcw className="h-3 w-3" />
                            Reschedule Slot
                          </button>
                          {b.payment_status === 'paid' && (
                            <button
                              onClick={async () => {
                                try {
                                  const confirmFullRefund = window.confirm("Are you sure you want to request a full refund?");
                                  if (!confirmFullRefund) return;
                                  
                                  const { data: refundRes, error: refundErr } = await supabase.functions.invoke("cancel-booking", {
                                    body: {
                                      booking_id: b.id,
                                      action: 'customer_choose_refund'
                                    }
                                  });

                                  if (refundErr || !refundRes?.success) {
                                    toast.error(refundRes?.error || refundErr?.message || "Failed to process refund");
                                  } else {
                                    toast.success(`Full refund of ₹${refundRes.refund_amount} initiated!`);
                                    fetchBookings();
                                  }
                                } catch (err: any) {
                                  toast.error("Error processing refund");
                                }
                              }}
                              className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-muted transition-all active:scale-[0.97]"
                            >
                              Get Full Refund
                            </button>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Refund Escalation Button for Customer */}
                    {activeTab === "cancelled" && b.payment_status === "paid" && b.refund_status !== "refunded" && (
                      <div className="mt-2.5">
                        {b.refund_status === "refund_requested" ? (
                          <div className="rounded-xl border border-purple-500/30 bg-purple-500/10 p-2.5 text-xs text-purple-300">
                            <p className="font-semibold flex items-center gap-1.5">
                              <AlertCircle className="h-3.5 w-3.5 text-purple-400" />
                              Refund Escalation Submitted
                            </p>
                            <p className="mt-0.5 text-[11px] text-purple-300/80">
                              Admin is reviewing your transaction. You will receive a notification once settled.
                            </p>
                          </div>
                        ) : (b.refund_status === "failed" || (b.refund_status === "processing" && isOlderThan1Hour(b.updated_at || b.cancelled_at))) ? (
                          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5">
                            <p className="text-xs font-semibold text-amber-300 flex items-center gap-1.5">
                              <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                              {b.refund_status === "failed" ? "Automatic Refund Failed" : "Refund Taking Longer Than 1 Hour?"}
                            </p>
                            <p className="mt-0.5 text-[11px] text-amber-200/80">
                              If funds have not credited to your account, request direct Admin assistance below.
                            </p>
                            <button
                              onClick={() => handleRequestAdminRefund(b.id)}
                              className="mt-2 flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-bold text-black hover:bg-amber-400 transition-all active:scale-[0.97]"
                            >
                              <AlertCircle className="h-3.5 w-3.5" />
                              Request Refund from Admin
                            </button>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                )}

                {/* ── Action Buttons ── */}
                {(b.status === "pending_payment" || (b.payment_method === "razorpay" && b.payment_status === "pending")) && b.status !== "cancelled" ? (() => {
                  const slotDt = getBookingSlotDateTime(b.booking_date, b.booking_time);
                  const isSlotExpired = slotDt ? (slotDt.getTime() - Date.now()) < 30 * 60 * 1000 : false;
                  const handleReschedulePending = () => {
                    navigate(`/booking/${b.salon_id}`, {
                      state: {
                        pendingBookingId: b.id,
                        personCount: b.person_count || 1,
                        selectedServices: b.services?.map((s: any) => s.id) || [],
                        servicesContent: b.services || [],
                      }
                    });
                  };

                  return (
                    <div className="mt-3 space-y-2.5 border-t border-border pt-3">
                      {isSlotExpired && (
                        <div className="rounded-xl border border-red-500/25 bg-red-500/10 px-3 py-2 text-[11px] text-red-300">
                          This slot time has passed (or is within 30 mins). Please reschedule to another date/time or cancel the booking.
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        {!isSlotExpired && (
                          <button
                            onClick={() => handleCompletePayment(b)}
                            disabled={isPayingBookingId === b.id}
                            className="flex-1 min-w-[140px] flex items-center justify-center gap-1.5 rounded-xl py-2.5 px-3 text-xs font-bold text-white transition-all active:scale-[0.98] disabled:opacity-60 shadow-sm"
                            style={{ background: "linear-gradient(135deg, #B8860B, #D4AF37)" }}
                          >
                            {isPayingBookingId === b.id ? (
                              <>
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                Checking Slot...
                              </>
                            ) : (
                              <>
                                <CreditCard className="h-3.5 w-3.5" />
                                Complete Payment
                              </>
                            )}
                          </button>
                        )}
                        <button
                          onClick={handleReschedulePending}
                          disabled={isPayingBookingId === b.id}
                          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 px-3 text-xs font-bold transition-all active:scale-[0.98] ${
                            isSlotExpired
                              ? "flex-1 text-white shadow-sm"
                              : "border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20"
                          }`}
                          style={isSlotExpired ? { background: "linear-gradient(135deg, #B8860B, #D4AF37)" } : undefined}
                        >
                          <RefreshCcw className="h-3.5 w-3.5" />
                          Reschedule
                        </button>
                        <button
                          onClick={() => { setCancelTarget(b); setCancelReason(""); }}
                          disabled={isPayingBookingId === b.id}
                          className="flex items-center gap-1 rounded-xl px-3 py-2.5 text-xs font-semibold text-red-400 transition-all active:scale-[0.97]"
                          style={{ background: "rgba(227,24,55,0.08)", border: "1px solid rgba(227,24,55,0.18)" }}
                        >
                          <X className="h-3.5 w-3.5" />
                          Cancel
                        </button>
                      </div>
                    </div>
                  );
                })() : activeTab === "upcoming" ? (() => {
                  const slotDt = getBookingSlotDateTime(b.booking_date, b.booking_time);
                  const isWithin30Min = slotDt ? (slotDt.getTime() - Date.now()) < 30 * 60 * 1000 : false;
                  return (
                    <div className="mt-3 space-y-2 border-t border-border pt-3">
                      {isWithin30Min && (
                        <p className="text-[11px] text-amber-400">
                          Appointment rescheduling is unavailable within 30 minutes of the scheduled time.
                        </p>
                      )}
                      <div className="flex items-center gap-2">
                        <button
                          disabled={isWithin30Min}
                          onClick={() => {
                            if (isWithin30Min) {
                              toast.error("Appointment rescheduling is unavailable within 30 minutes of the scheduled time.");
                              return;
                            }
                            navigate(`/booking/${b.salon_id}`, {
                              state: {
                                reschedulingBookingId: b.id,
                                personCount: b.person_count || 1,
                                selectedServices: b.services?.map((s: any) => s.id) || [],
                                servicesContent: b.services || [],
                              }
                            });
                          }}
                          className={`flex-1 flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-bold transition-all ${
                            isWithin30Min
                              ? "border-border bg-muted/40 text-muted-foreground opacity-50 cursor-not-allowed"
                              : "border-primary/40 bg-primary/10 text-primary hover:bg-primary/20 active:scale-[0.97]"
                          }`}
                        >
                          <RefreshCcw className="h-3.5 w-3.5" />
                          Reschedule
                        </button>
                        <button
                          onClick={() => { setCancelTarget(b); setCancelReason(""); }}
                          className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold text-red-400 transition-all active:scale-[0.97]"
                          style={{ background: "rgba(227,24,55,0.08)", border: "1px solid rgba(227,24,55,0.18)" }}
                        >
                          <X className="h-3.5 w-3.5" />
                          Cancel Booking
                        </button>
                      </div>
                    </div>
                  );
                })() : null}
              </motion.div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export default BookingsPage;
